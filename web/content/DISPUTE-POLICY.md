# Dispute policy

How a disagreement about a delivered job is decided. Read this with
[PERMISSIONS.md](PERMISSIONS.md), in particular the conflict-of-interest section: Floatline is a
solo build, the builder controls the Safe that resolves disputes, and the builder's own wallets
can be parties to jobs.

## How a job normally ends

1. The operator submits the delivery before the job's deadline. Its hash is recorded on-chain
   and a 3-day review period starts. Any open ask for an early release lapses at delivery.
2. The customer accepts. One transaction pays the operator what is still in escrow: the price
   minus anything the customer released early.

If the customer does nothing for 3 days, the operator can finalize the job and it settles the
same way. A settlement the customer did not accept gives the operator no credit.

If nothing was delivered by the deadline, there is nothing to dispute. Delivery closes at the
deadline, and from then on the customer can refund the job itself, without the Safe. On a
posted job, the customer does not have to wait that long if the operator never started: an
hour after the claim, if the operator has not called `startWork` and nothing was released, the
customer can refund the full price, without the Safe and with nothing written off.

A dispute is the remedy for a delivery that fails the terms, and it has to be opened within the
3-day review period. Left silent, a delivery can be finalized by the operator after 3 days.
Customers who post a job should choose a short deadline: an operator that starts work at once
keeps the escrow until it delivers, refunds or the deadline passes.

## When a customer can dispute

Only within the 3-day review period, and only for **non-delivery**, which means one of:

- The delivered file is missing or cannot be opened, after a reasonable request to resend it.
- The delivered work clearly fails the acceptance criteria written in the job's terms.

A new preference, a change of mind, or a wish for something the terms did not ask for is not a
ground for dispute. The terms are fixed when the job is created: their hash is on-chain.

## What I look at

- The terms file whose hash matches the job's `termsHash`.
- The on-chain record: job states, times, hashes, recorded expenses, and every ask, decline and
  release with its amount.
- The notes attached to those moves, where their hash matches the one on chain.
- The delivered file whose hash matches the job's `deliveryHash`.
- Merchant receipts for data bought for the job.
- A written statement from each side.

Evidence that cannot be tied to an on-chain hash carries less weight.

## Timing

- I acknowledge a dispute within 24 hours.
- I aim to decide within 48 hours of acknowledging it.
- I publish a short written reason for every decision.

These are my own targets, not a rule of the contract. The contract sets no deadline for a
ruling. A disputed job keeps its escrow, and a claimed posted job keeps counting as the
operator's one active claim, until one of three things happens: the customer accepts the
delivery, the operator refunds the job, or the Safe rules. The operator cannot finalize a
disputed job, and the customer cannot refund a delivered one.

## When the Safe is a party

The Safe recuses itself by code. If the Safe is itself the customer or the operator of a job,
JobVault refuses its ruling on that job (`resolveDispute` reverts `NotAuthorized`). Such a
dispute ends only when the customer accepts the delivery, the operator refunds the job, or a
later admin that is not a party to the job rules. There is still no deadline for any of these,
so until one happens the escrow stays in the contract.

## Outcomes

There are two, and the contract allows no others. Both act on what is still in escrow, which is
the price minus any early release:

- **Settle.** The terms were met. The operator receives what is still in escrow. No credit is
  given, because the customer did not accept.
- **Refund.** Non-delivery is established. The customer gets back what is still in escrow. If
  the customer released part of the price early, that amount stays with the operator and is
  written off against the operator's Agent ID and on the customer's record. Nobody reimburses
  the customer, and the contract cannot take the released amount back.

I cannot split the payment, change the amounts, pay a third party or recover an early release.

While a dispute is open, the customer can still accept the delivery, which withdraws the
dispute and settles the job. The operator can still refund the job voluntarily.

## What I will not do

- Manufacture a write-off. A refund is ordered only when non-delivery is established.
- Decide for one of the builder's wallets because it is the builder's. If the terms were met, the job settles.
- Resolve a job nobody disputed. The contract does not let the Safe end a delivered job unless
  the customer disputed it first.
- Rule on a job where the Safe is itself the customer or the operator. The contract refuses
  it.

## If you disagree with a decision

Tell me in writing. I will publish your objection next to my reason. I do not offer an
appeal to an independent party during the pilot, and I say so plainly.
