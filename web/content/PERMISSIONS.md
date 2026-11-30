# Permissions

Who controls what in Floatline, and what nobody controls. Everything below can be checked
against the verified source of `JobVault` and `FloatPool`.

> **To fill in at deployment:** the Safe address, its signers and its threshold (2-of-3 or
> 1-of-2), and the two contract addresses. Until then the "Safe" below means "the admin address
> both contracts were deployed with".

## Summary

The team's Safe can pause new risk, set caps within fixed ceilings, approve which customers'
jobs can draw advances, approve team depositors, and settle a delivery the customer has
disputed. It cannot move escrow, change who gets paid or how much, erase or edit credit
history, upgrade the contracts, or change the token or the registry.

The deployer key has no powers. Both contracts are deployed with the Safe as admin.

## What the Safe can do

| Power | Function | Limit |
| --- | --- | --- |
| Pause or unpause JobVault | `JobVault.setPaused` | Pausing stops `createJob`, `fund`, `postJob` and `claimJob` only. Unpausing requires the pool to be wired and the job cap set. |
| Pause or unpause FloatPool | `FloatPool.setPaused` | Pausing stops `deposit` and `requestAdvance` only. |
| Set the per-job price cap | `JobVault.setMaxJobPayment` | Between 2 and 20 USDT; the 20 is fixed in the bytecode. Applies immediately. |
| Set the pool caps | `FloatPool.setCaps` | Lifetime exposure at most 100 USDT and one advance at most 10 USDT; both ceilings are fixed in the bytecode. Lowering is immediate. Raising waits 2 days (`executeCapsRaise`) and can be cancelled. |
| Approve a customer for advances | `FloatPool.grantAdvanceEligibleCustomer` | The wallet must hold an Agent ID. Affects future advances only. |
| Remove a customer's approval | `FloatPool.revokeAdvanceEligibleCustomer` | Future advances only. Open advances and every exit are unaffected. |
| Approve or remove a depositor | `FloatPool.setDepositorAllowed` | Team addresses only. Removing one never touches shares it already holds, and it can still withdraw. |
| Resolve a disputed delivery | `JobVault.resolveDispute` | Only after the customer disputed. Two outcomes: the normal settlement, or a full refund to the customer. Amounts and payees cannot be changed. |
| Refund an undelivered job after its deadline | `JobVault.refund` | Full refund to the customer. The customer can do the same. Not possible once work is delivered. |
| Cancel a job that was never funded | `JobVault.cancel` | No money is involved. Either party can do the same. |
| Withdraw a posted job nobody claimed, after its deadline | `JobVault.cancelPosted` | The full price goes back to the customer who posted it, never anywhere else. The customer can do the same at any time before a claim. |
| Wire the two contracts together | `wireFloatPool`, `wireJobVault` | Once, at setup. Each checks the other uses the same token and registry. Cannot be changed afterwards. |
| Hand the admin role to another address | `transferAdmin`, then `acceptAdmin` | Two steps, with a 2-day delay, on each contract. The current admin can cancel during the delay. |

## What stays open when everything is paused

Pausing stops money going in and risk going on. Every path that takes money out stays open,
with both contracts paused and even if the Agent ID registry is unreachable:

- the customer accepting a delivery (which pays the pool and the operator),
- the operator finalizing after the 3-day review period,
- the customer disputing, and the Safe resolving the dispute,
- refunds and cancellations, including withdrawing a posted job nobody claimed,
- pool withdrawals.

## What nobody can do

None of these exist in the code:

- Upgrade either contract, or replace its logic.
- Move, sweep or redirect escrowed funds.
- Change a job's price, parties or payout.
- Edit, reset or delete credit history for any Agent ID.
- Change the settlement token or the Agent ID registry.
- Raise the 100 USDT lifetime exposure ceiling, the 10 USDT advance ceiling or the 20 USDT job
  ceiling.
- Create a job on someone's behalf: only the operator named on a job can create it, only the
  customer can post one, and a posted job goes to the holder who sends the claim.
- Let a wallet without an Agent ID create, post or claim a job, or borrow.
- Accept outside deposits: the deposit allowlist cannot be switched off.

## Conflict of interest

During the pilot, the team supplies the only customers whose jobs can draw advances, and the
team also controls the Safe that resolves disputes. This is not independent arbitration. A
dispute between an outside operator and a team customer is decided by the team, under the
written [dispute policy](DISPUTE-POLICY.md), with the reason published.

## Risk notice

- An advance is a loan from the team's pool against a payment already in escrow. Repayment is
  not guaranteed, and an Agent ID is not collateral.
- If a job with an open advance is refunded, the pool takes the loss and the advance is written
  off permanently against the operator's Agent ID.
- The pool is funded only by the team. Nobody is offered a return on it.
- The contracts cannot make an operator spend an advance on the job.
- The contracts have been tested, not audited by a third party.

## Off-chain services

- **Data merchant and API** (`backend/`): holds no private key. It receives USDT payments at a
  team wallet and reads the chain. It cannot move anyone's funds.
- **Website**: read-only. Nobody connects a wallet to it.
- **Skill** (`skills/floatline/`): its helper builds calldata and reads state. It never signs.
  Every transaction is previewed and confirmed by the user in their own Agentic Wallet.
