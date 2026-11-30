# Permissions

Who controls what in Floatline, who signs each move, and what nobody controls. Everything below
can be checked against the verified source of `JobVault`, the one Floatline contract.

> **To fill in at deployment:** the Safe address, its signers and its threshold (2-of-3 or
> 1-of-2), and the JobVault address. Until then the "Safe" below means "the admin address
> JobVault was deployed with".

## Summary

The team's Safe can pause new risk, set the per-job price cap within fixed bounds, rule on a
delivery the customer has disputed, refund an undelivered job or withdraw an unclaimed posted
job after its deadline, and hand the admin role to another address with a 2-day delay. It
cannot release, ask for or decline an early payment, move escrow anywhere but to a job's own
customer or operator, change who gets paid or how much, erase or edit credit history, upgrade
the contract, or change the token or the registry. It does not choose whose jobs can carry an
early release, and no team money is at stake in any job.

The deployer key has no powers. JobVault is deployed with the Safe as admin.

## What the Safe can do

| Power | Function | Limit |
| --- | --- | --- |
| Pause or unpause | `JobVault.setPaused` | Pausing stops new risk only: `createJob`, `fund`, `postJob`, `claimJob`, `requestAdvance` and `releaseAdvance`. Unpausing requires the job cap to be set. |
| Set the per-job price cap | `JobVault.setMaxJobPayment` | Between 2 and 20 USDT; both bounds are fixed in the bytecode. The launch value is 5. Applies immediately, also to a created job not yet funded or a posted job not yet claimed. A funded job is never affected. |
| Resolve a disputed delivery | `JobVault.resolveDispute` | Only after the customer disputed. Two outcomes, both on what is still in escrow (the price minus any early release): settle it to the operator, with no credit, or refund it to the customer, which writes off any early release against the operator's Agent ID. Amounts and payees cannot be changed. |
| Refund an undelivered job after its deadline | `JobVault.refund` | Only after the deadline and only if nothing was delivered. What is still in escrow goes to the customer, never anywhere else, and any early release is written off. The customer can do the same. |
| Cancel a job that was never funded | `JobVault.cancel` | No money is involved. The customer or the operator can do the same. |
| Withdraw a posted job nobody claimed, after its deadline | `JobVault.cancelPosted` | The full price goes back to the customer who posted it, never anywhere else. The customer can do the same at any time before a claim. |
| Hand the admin role to another address | `transferAdmin`, then `acceptAdmin` | Two steps, with a 2-day delay. The current admin can cancel during the delay by transferring to itself. |

## Who signs each move

Every move is a transaction its signer sends from its own wallet straight to JobVault. Nothing
is signed or sent for anyone by Floatline's code.

| Move | Signed by | Money |
| --- | --- | --- |
| Fund a created job, or post a job | The customer | The price, from the customer's wallet into escrow. The allowance must equal the price exactly. |
| Ask for an early release | The operator | None. |
| Decline an ask | The customer | None. A suggested lower figure binds nobody. |
| Release early | The customer | The released amount, from escrow to the operator. The only way escrow leaves before a job ends. |
| Accept a delivery | The customer | What is still in escrow, to the operator. |
| Finalize a delivery after 3 silent days | The operator | What is still in escrow, to the operator, with no credit. Not possible once the customer disputed. |
| Rule on a disputed delivery | The Safe | What is still in escrow, to the operator (settle) or to the customer (refund). |
| Refund | The operator, at any time before the job ends; the customer or the Safe, only after the deadline and only if nothing was delivered | What is still in escrow, to the customer. Any early release is written off. |
| Cancel a created job that was never funded | The customer, the operator or the Safe | None. |
| Withdraw a posted job nobody claimed | The customer at any time; the Safe only after the deadline | The full price, to the customer. |

"Money moves only in the payer's own transaction" holds for the early release alone: the
customer sends it. Every other payout moves in the transaction of whoever ends the job, as
listed, and goes only to the job's own customer or operator. The Safe never receives tokens,
unless the Safe is itself a party to the job.

## What stays open when everything is paused

Pausing stops money going in and new risk. Asking for and releasing an early payment stop,
because a release is new risk for the customer. Every other path stays open, with JobVault
paused and even if the Agent ID registry is unreachable:

- the customer declining an ask,
- the operator starting work, recording expenses and delivering before the deadline,
- the customer accepting a delivery, which pays the operator what is still in escrow,
- the operator finalizing after the 3-day review period,
- the customer disputing, and the Safe resolving the dispute,
- refunds and cancellations, including withdrawing a posted job nobody claimed.

## What nobody can do

None of these exist in the code:

- Upgrade the contract, or replace its logic.
- Ask for, decline or release an early payment on someone else's job. Only the job's operator
  asks, and only the job's customer declines or releases. The Safe has no negotiation function.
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

The team controls the Safe that resolves disputes, and team wallets can also post, fund or take
jobs; they are flagged on the proof page. This is not independent arbitration. A dispute that
involves a team wallet is decided by the team, under the written
[dispute policy](DISPUTE-POLICY.md), with the reason published. The contract sets no deadline
for a ruling; the dispute policy says what that means.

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
- Floatline charges no protocol fee; each user pays BSC network gas. There are no returns for
  anyone.
- The contract has been tested, not audited by a third party.

## Off-chain services

- **Data merchant and API** (`backend/`): holds no private key and has no login. It receives
  USDT payments for datasets at a team wallet and reads the chain. It keeps a published file
  (a job's terms, a delivery, or a note on an ask, decline or release) only when its hash is
  already on chain. It cannot move anyone's funds.
- **Website**: read-only. Nobody connects a wallet to it.
- **Skill** (`skills/floatline/`): its helper builds calldata and reads state. It never signs.
  Every transaction is previewed and confirmed by the user in their own Agentic Wallet. Nothing
  is batched and nothing is released automatically.
