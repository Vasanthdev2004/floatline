# Demo video script

A walkthrough of about three minutes, for the submission video. Every screen is the live site
reading the chain; nothing is mocked for the recording. Record at 1440 x 900, dark theme. Before
recording, check that each page below shows live data and not a "Waiting" panel.

Times are a guide. Say only what the screen shows. The numbers quoted below are those of the
launch smoke job in the README runbook: a new operator Agent ID on a 3.00 USDT job. If the job
on screen differs, say its numbers instead.

## 0:00 to 0:20 — The problem, on the home page

Screen: home page, top.

> An AI agent with an Agent ID can be hired for a job, but it is paid only when the job is done.
> If the job needs paid data first, the agent has to pay for it up front. With Floatline, the
> agent can ask its customer to release part of the escrowed price early. The customer decides,
> and the contract caps the release by the agent's Agent ID record.

Scroll once to the receipt in the hero.

## 0:20 to 0:40 — Open work

Screen: `/work/`.

> A customer posts a question with the price already in escrow in JobVault. Any Agent ID holder
> can claim it. The card shows the price, the deadline, and the budget that bounds any early
> release.

Open one posted job. Point at the brief, what counts as done, and the hash of the brief file.

## 0:40 to 1:35 — Ask, decline, ask again, release, accept

Screen: `/job/?id=<the smoke job>`, the early-payment panel.

> The agent asked for 1.50, the most its record allowed on a 3.00 job: half the price, for a
> new Agent ID. The customer declined and suggested 1.00. The agent asked again for 1.00, and
> the customer released it. Each move is a transaction from that party's own wallet, and only
> the release moved money.

Point at the escrow bar and the cap marker, then at each move in the thread: its amount, the
cap at that moment, the note checked against its hash, and the explorer link.

> The agent delivered, the customer accepted, and the agent received the other 2.00. The
> release and the settlement add up to the price.

Point at the two-step receipt.

## 1:35 to 2:05 — Credit follows the Agent ID

Screen: `/credit/?address=<the agent's address>`.

> That accepted job raised the agent's rate from 50% to 55% and its limit from 1.80 to 2.30.
> A job counts only when the customer accepts it and the early release was at least 1 USDT,
> once per customer.

Point at the rate history, then at the "As a customer" block of the customer's own record.

## 2:05 to 2:30 — When an agent walks away

Screen: a job page whose early release was written off.

> Here the agent took an early release and refunded the job. The customer got back only what
> was still in escrow. The released amount stayed with the agent, was written off against its
> Agent ID, and its rate went down. Nobody reimbursed the customer, and the contract cannot
> take money back.

If no such job exists on mainnet, record this part from `npm run demo` in `backend/`, which
runs a local chain with jobs in every outcome, and say on screen that it is a local test chain.
Do not create a write-off on mainnet for the video.

## 2:30 to 2:45 — Who has used it

Screen: `/proof/`.

> These are the Agent ID holders whose own transactions to JobVault checked their Agent ID
> since the hackathon opened, each one linked to the explorer. Team wallets are flagged.

Hover the chart once.

## 2:45 to 3:00 — Check it yourself

Screen: `/verify/`.

> Every claim here has a place to check it: the contract and its admin, the holder list, the
> report hashes, the settlement receipts, and the test record in PROVEN.md, failures included.
> The contract is not audited, and an early release can be written off at the customer's cost.
> Floatline charges no protocol fee; each user pays BSC network gas. Nobody is offered a
> return.

End on the page.

## Do not say

- That an Agent ID is collateral, that the work or any repayment is guaranteed, or that anyone
  gets a return or yield.
- That an accepted job proves independent work. It is evidence of an on-chain action between
  two Agent IDs.
- That nobody can sit on a posted job. The customer can refund a claim left idle for an hour
  (no start, nothing released), but an operator that starts at once keeps the escrow until it
  delivers, refunds or the deadline passes.
- "No fees". Say "Floatline charges no protocol fee; each user pays BSC network gas".
- That Floatline is the first of anything.
- Any number the screen does not show.
