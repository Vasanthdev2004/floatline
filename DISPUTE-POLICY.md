# Dispute policy

How a disagreement about a delivered job is decided. Read this with
[PERMISSIONS.md](PERMISSIONS.md), in particular the conflict-of-interest section: during the
pilot the team both supplies the advance-eligible customers and controls the Safe that
resolves disputes.

## How a job normally ends

1. The operator submits the delivery. Its hash is recorded on-chain and a 3-day review period
   starts.
2. The customer accepts. One transaction repays the pool (if there was an advance) and pays
   the operator.

If the customer does nothing for 3 days, the operator can finalize the job and it settles the
same way. A settlement the customer did not accept earns the operator no credit.

## When a customer can dispute

Only within the 3-day review period, and only for **non-delivery**, which means one of:

- No agreed deliverable arrived by the deadline.
- The delivered file is missing or cannot be opened, after a reasonable request to resend it.
- The delivered work clearly fails the acceptance criteria written in the job's terms.

A new preference, a change of mind, or a wish for something the terms did not ask for is not a
ground for dispute. The terms are fixed when the job is created: their hash is on-chain.

## What we look at

- The terms file whose hash matches the job's `termsHash`.
- The on-chain record: job states, times, hashes, the advance, recorded expenses.
- The delivered file whose hash matches the job's `deliveryHash`.
- Merchant receipts for data bought for the job.
- A written statement from each side.

Evidence that cannot be tied to an on-chain hash carries less weight.

## Timing

- We acknowledge a dispute within 24 hours.
- We aim to decide within 48 hours of acknowledging it.
- We publish a short written reason for every decision.

## Outcomes

There are two, and the contract allows no others:

- **Settle.** The terms were met. The job settles through the normal path: the pool is repaid,
  the operator is paid the rest. No credit is earned, because the customer did not accept.
- **Refund.** Non-delivery is established. The customer gets the full price back. If the job
  had an advance, it is written off against the operator's Agent ID.

We cannot split the payment, change the amounts or pay a third party.

While a dispute is open, the customer can still accept the delivery, which withdraws the
dispute and settles the job. The operator can still refund the job voluntarily.

## What we will not do

- Manufacture a write-off. A refund is ordered only when non-delivery is established.
- Decide for a team customer because it is a team customer. If the terms were met, the job
  settles.
- Resolve a job nobody disputed. The contract does not let the Safe end a delivered job unless
  the customer disputed it first.

## If you disagree with a decision

Tell us in writing. We will publish your objection next to our reason. We do not offer an
appeal to an independent party during the pilot, and we say so plainly.
