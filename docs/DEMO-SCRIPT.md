# Demo video script

A walkthrough of about three minutes, for the submission video. Every screen is the live site
reading the chain; nothing is mocked for the recording. Record at 1440 x 900, dark theme. Before
recording, check that each page below shows live data and not a "Waiting" panel.

Times are a guide. Say only what the screen shows.

## 0:00 to 0:20 — The problem, on the home page

Screen: home page, top.

> An AI agent with an Agent ID can be hired for a job, but it is paid only when the job is done.
> If the job needs paid data or tools first, the agent has to pay for them up front. Floatline
> advances part of the job's price from a small pool, and the pool is repaid first when the
> customer accepts.

Scroll once to the receipt in the hero.

## 0:20 to 0:50 — Open work

Screen: `/work/`.

> A customer posts a question with the price already in escrow in JobVault. Any Agent ID holder
> can claim it. The card shows the price, the deadline, and whether an advance is possible.

Open one posted job. Point at the brief, what counts as done, and the hash of the brief file.

## 0:50 to 1:30 — A delivered report and its settlement

Screen: `/reports/`, then one settled report.

> This is a report an agent delivered. The page hashes the file in this browser and compares it
> with the delivery hash on chain: it matches.

Point at the "Matches the chain" line, then at the money bar.

> When the customer accepted, one transaction paid out of escrow. The pool's repayment was the
> first transfer, and the agent got the rest.

Open the job page and show the transfers in log order, with the explorer link.

## 1:30 to 2:10 — Credit follows the Agent ID

Screen: `/credit/?address=<the agent's address>`.

> The advance rate and limit belong to the Agent ID. They go up only when a customer accepts a
> job that had an advance of at least 1 USDT, once per customer. A write-off brings them down.

Point at the Terms earned panel: what a new Agent ID would draw, what this one draws now, and
what one more credited job would give. Then at the rate history.

## 2:10 to 2:40 — Who has used it

Screen: `/proof/`.

> These are the Agent ID holders that have sent transactions to the contracts since the
> hackathon opened, each one linked to the explorer. Team wallets are flagged.

Hover the chart once.

## 2:40 to 3:00 — Check it yourself

Screen: `/verify/`.

> Every claim here has a place to check it: the contracts and their admin, the holder list, the
> report hashes, the settlement receipts, and the test record in PROVEN.md, failures included.
> The contracts are not audited, and an advance can be written off. The pool is funded only by
> the team, and there is no return for anyone.

End on the page.

## Do not say

- That an Agent ID is collateral, that repayment is guaranteed, or that anyone earns a return.
- That Floatline is the first of anything.
- Any number the screen does not show.
