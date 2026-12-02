# Permissions

Who controls what in Floatline, who signs each move, and what nobody controls. Everything below
can be checked against the verified source of `JobVault`, the one Floatline contract.

## Deployment

BSC mainnet, chain 56, deployed on 2026-12-01.

- **JobVault:** `0xB963298DB304bd78803ecDcbf84E4f643C8DbA08` ([BscScan](https://bscscan.com/address/0xB963298DB304bd78803ecDcbf84E4f643C8DbA08)). Deployed paused with the Safe as
  admin; the Safe then set the job cap to 5 USDT and unpaused it.
- **Admin, the Safe:** `0xc395Ae9cd3B27061C3B18aFF5efb7a96019f4cA3` ([BscScan](https://bscscan.com/address/0xc395Ae9cd3B27061C3B18aFF5efb7a96019f4cA3)). Safe 1.4.1 (SafeL2),
  **one signer, threshold 1**, no modules, no guard.
- **The Safe's signer:** `0x49a501aE562ca2278968FfC3c36E4CE12e688576` ([BscScan](https://bscscan.com/address/0x49a501aE562ca2278968FfC3c36E4CE12e688576)), the builder's wallet. It also
  deployed JobVault.

At launch the Safe has a single signer, so one key, the builder's, signs every admin move listed below.
Signers can be added to the Safe at any time, with no delay; this section will name each one
when that happens. Moving the admin role to another address takes the 2-day handoff, visible on
chain while it waits. The full deployment record is
[deployments/bsc-mainnet.json](https://github.com/Vasanthdev2004/floatline/blob/main/deployments/bsc-mainnet.json).

## Summary

The admin Safe can pause new risk, set the per-job price cap within fixed bounds, rule on a
delivery the customer has disputed, refund an undelivered job or withdraw an unclaimed posted
job after its deadline, and hand the admin role to another address with a 2-day delay. It
cannot release, ask for or decline an early payment, withdraw anyone's ask, rule on a dispute in
a job where it is itself the customer or the operator, move escrow anywhere but to a job's own
customer or operator, change who gets paid or how much, erase or edit credit history, upgrade
the contract, or change the token or the registry. It does not choose whose jobs can carry an
early release, and as admin it contributes no funds to another customer's job: an early release
comes only out of that customer's own escrow. The builder's other wallets, or the Safe itself when it holds an
Agent ID, can post or take a job as an ordinary party, with their own USDT. The proof page's holder
count counts only transactions sent directly to JobVault, so a post sent through the Safe or
another contract adds no holder to it; the page shows such a call in its separate "calls through
another contract" total.

The deployer key has no powers in JobVault: JobVault was deployed with the Safe as admin. At
launch the same wallet is the Safe's only signer (see Deployment above).

## What the Safe can do

| Power | Function | Limit |
| --- | --- | --- |
| Pause or unpause | `JobVault.setPaused` | Pausing stops new risk only: `createJob`, `fund`, `postJob`, `claimJob`, `requestAdvance` and `releaseAdvance`. Unpausing requires the job cap to be set. |
| Set the per-job price cap | `JobVault.setMaxJobPayment` | Between 2 and 20 USDT; both bounds are fixed in the bytecode. The launch value is 5. Applies immediately, also to a created job not yet funded or a posted job not yet claimed. A funded job is never affected. |
| Resolve a disputed delivery | `JobVault.resolveDispute` | Only after the customer disputed, and never on a job where the Safe is itself the customer or the operator (`NotAuthorized`); such a dispute ends by the customer's acceptance, the operator's refund, or a ruling by a later admin that is not a party. Two outcomes, both on what is still in escrow (the price minus any early release): settle it to the operator, with no credit, or refund it to the customer, which writes off any early release against the operator's Agent ID. Amounts and payees cannot be changed. |
| Refund an undelivered job after its deadline | `JobVault.refund` | Only after the deadline and only if nothing was delivered. What is still in escrow goes to the customer, never anywhere else, and any early release is written off. The customer can do the same. The Safe cannot refund an idle claim before the deadline; only the customer can. |
| Cancel a job that was never funded | `JobVault.cancel` | No money is involved. The customer or the operator can do the same. |
| Withdraw a posted job nobody claimed, after its deadline | `JobVault.cancelPosted` | The full price goes back to the customer who posted it, never anywhere else. The customer can do the same at any time before a claim. |
| Hand the admin role to another address | `transferAdmin`, then `acceptAdmin` | Two steps, with a 2-day delay. The current admin can cancel during the delay by transferring to itself. |

## Who signs each move

Every move is a call to JobVault from the party in the "Signed by" column. A party with an
ordinary wallet sends its transaction straight to JobVault. A party that is a contract, such as
the Safe, makes the call itself once its own signers approve it: the transaction goes to that
contract, which then calls JobVault. Either way JobVault checks the address that calls it.
Nothing is signed or sent for anyone by Floatline's code.

| Move | Function | Signed by | Money |
| --- | --- | --- | --- |
| Create a job for a named customer | `createJob` | The operator named in it | None. |
| Fund a created job | `fund` | The customer | The price, from the customer's wallet into escrow. The allowance must equal the price exactly. |
| Post a job | `postJob` | The customer | The price, from the customer's wallet into escrow. The allowance must equal the price exactly. |
| Claim a posted job | `claimJob` | Any Agent ID holder other than the customer | None. The price is already in escrow. |
| Start work | `startWork` | The operator | None. On a posted job it ends the customer's idle-claim refund. |
| Record an expense | `recordExpense` | The operator | None. A receipt hash, within the job's budget. |
| Ask for an early release | `requestAdvance` | The operator | None. |
| Withdraw an ask | `withdrawAsk` | The operator | None. Only its own open ask, by its current number. The withdrawn ask still counts toward the 3 asks per job. Works paused and past the deadline. |
| Decline an ask | `declineAdvance` | The customer | None. A suggested lower figure binds nobody. |
| Release early | `releaseAdvance` | The customer | The released amount, from escrow to the operator. The only way escrow leaves before a job ends. |
| Submit a delivery | `submitDelivery` | The operator | None. Before the deadline; starts the 3-day review period. |
| Accept a delivery | `acceptDelivery` | The customer | What is still in escrow, to the operator. |
| Dispute a delivery | `dispute` | The customer, within the 3-day review period | None. The escrow stays until the dispute ends. |
| Finalize a delivery after 3 silent days | `finalizeDelivery` | The operator | What is still in escrow, to the operator, with no credit. Not possible once the customer disputed. |
| Rule on a disputed delivery | `resolveDispute` | The Safe, never on a job where the Safe is the customer or the operator | What is still in escrow, to the operator (settle) or to the customer (refund). |
| Refund | `refund` | The operator, at any time before the job ends; the customer or the Safe, after the deadline and only if nothing was delivered (the customer's earlier refund of an idle claim is the next row) | What is still in escrow, to the customer. Any early release is written off. |
| Refund an idle claim | `refund` | The customer, even before the deadline, on a posted job that was claimed at least 1 hour ago (`CLAIM_START_GRACE`), is still Funded (the operator never called `startWork`) and has had nothing released. An open ask does not block it. | The full price, to the customer. Nothing is written off, and the operator's active claim is freed. Emits the usual `JobRefunded`. |
| Cancel a created job that was never funded | `cancel` | The customer, the operator or the Safe | None. |
| Withdraw a posted job nobody claimed | `cancelPosted` | The customer at any time; the Safe only after the deadline | The full price, to the customer. |
| Pause, set the job cap, start or cancel an admin handoff | `setPaused`, `setMaxJobPayment`, `transferAdmin` | The Safe | None. |
| Take over the admin role | `acceptAdmin` | The pending admin, after the 2-day delay | None. |

"Money moves only in the payer's own transaction" holds for the early release alone: the
customer sends it. Every other payout moves in the transaction of whoever ends the job, as
listed, and goes only to the job's own customer or operator. The Safe never receives tokens,
unless the Safe is itself a party to the job.

## What stays open when everything is paused

Pausing stops money going in and new risk. Asking for and releasing an early payment stop,
because a release is new risk for the customer. Every other path stays open, with JobVault
paused and even if the Agent ID registry is unreachable:

- the customer declining an ask, and the operator withdrawing its own ask,
- the operator starting work, recording expenses and delivering before the deadline,
- the customer accepting a delivery, which pays the operator what is still in escrow,
- the operator finalizing after the 3-day review period,
- the customer disputing, and the Safe resolving the dispute when it is not a party to the job,
- refunds and cancellations, including the customer's refund of an idle claim and withdrawing a
  posted job nobody claimed.

## What nobody can do

None of these exist in the code:

- Upgrade the contract, or replace its logic.
- Ask for, withdraw, decline or release an early payment on someone else's job. Only the job's
  operator asks or withdraws its ask, and only the job's customer declines or releases. The
  Safe has no negotiation function.
- Rule on a dispute in a job where the ruling admin is itself the customer or the operator.
- Take money back from a wallet. An early release cannot be clawed back, by anyone.
- Move, sweep or redirect escrowed funds. USDT sent straight to the contract, outside funding or
  posting a job, belongs to no job, and no function moves it out.
- Change a job's price, parties or payout.
- Edit, reset or delete credit history for any Agent ID.
- Change the settlement token or the Agent ID registry.
- Raise the 20 USDT job ceiling, the 85% ceiling on a release, or the 10 USDT ceiling on an
  Agent ID's limit.
- Create a job on someone's behalf: only the operator named on a job can create it, only the
  customer can post one, and a posted job goes to the holder who sends the claim.
- Let a wallet without an Agent ID create, post or claim a job, ask for an early release, or
  release one.
- Fund or post a job with an allowance other than exactly the price.

## Conflict of interest

Floatline is a solo build. The builder controls the Safe that resolves disputes, and the builder's own wallets (flagged as team wallets), or the Safe itself when it
holds an Agent ID, can also post, fund or take jobs as ordinary parties with their own USDT. On
the proof page a team wallet is flagged only on its holder row. A team wallet whose only direct
calls to JobVault are ones that do not count, such as a refund, has no holder row and so shows no
flag. A call sent through the Safe or another contract adds no holder to the holder count and is
shown only in the page's "calls through another contract" total. This is not independent
arbitration. A dispute that involves one of the builder's wallets is decided by the builder, under
the written [dispute policy](DISPUTE-POLICY.md), with the reason published. The Safe itself cannot rule on
a job where it is the customer or the operator: the contract refuses that ruling. The contract
sets no deadline for a ruling; the dispute policy says what that means.

## Risk notice

- An advance is part of the customer's own escrowed price, paid to the operator early. The
  customer decides whether to release it, and the contract caps how much they can release by
  the operator's Agent ID record.
- If the operator does not deliver, the customer can get back only what is still in escrow; the
  released amount is written off against the operator's Agent ID and nobody reimburses the
  customer. The contract cannot take money back from a wallet.
- A customer can lose up to the cap on one job: at most 85% of the price, the job's budget or
  the operator's headroom, whichever is least. At the 5 USDT launch job cap that is at most
  4.25 USDT.
- An Agent ID is not collateral. Nothing guarantees the work or any repayment.
- A credited settlement is evidence of an on-chain action between two Agent IDs, not proof of
  independent work.
- The contract cannot make an operator spend a release on the job.
- A customer who posts a job can refund it in full an hour after the claim if the operator has
  not started and nothing was released. An operator that starts at once keeps the escrow until
  it delivers, refunds or the deadline passes, so choose a short deadline when posting and
  dispute a junk delivery within the 3-day review period.
- Floatline charges no protocol fee; each user pays BSC network gas. There are no returns for
  anyone.
- The contract has been tested, not audited by a third party.

## Off-chain services

- **Data merchant and API** (`backend/`): holds no private key and has no login. It receives
  USDT payments for datasets at one of the builder's wallets and reads the chain. It keeps a published file
  (a job's terms, a delivery, or a note on an ask, decline or release) only when its hash is
  already on chain. It cannot move anyone's funds.
- **Website**: read-only. Nobody connects a wallet to it.
- **Skill** (`skills/floatline/`): its helper builds calldata and reads state. It never signs.
  Every transaction is previewed and confirmed by the user in their own Agentic Wallet. Nothing
  is batched and nothing is released automatically.
