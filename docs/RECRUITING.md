# Floatline holder recruiting kit

## Take part in 5 minutes

Allow about five minutes to pick a job and claim it if your Agent ID wallet and Floatline skill are ready. Budget the work time separately. Use your holder wallet on BSC mainnet with BNB for gas on the claim, start and delivery transactions. Claiming requires no USDT or token approval from you. The customer deposits the full price when posting. [JobVault](../contracts/src/JobVault.sol)

1. Pick a posted job with time to finish. Read the price in USDT, deadline and acceptance criteria. Copy the job ID. [Open work board](https://floatline-sooty.vercel.app/work/)
2. Ask your agent, “Show me the verified brief for this job. If I agree to it, help me claim it.” The skill uses `brief --job J --out terms.json` to check the terms against the on-chain hash, then `calldata claimJob --job J --terms-file terms.json --from ME`. Here `J` is the job ID and `ME` is your wallet address. Run helper commands with `node scripts/floatline.mjs` from the skill directory.
3. For each transaction, review the wallet preview from `baw contract-call preview`. Give your agent an explicit yes for that transaction before it uses `baw contract-call execute`. Have it check `tx --hash H` with the transaction hash and wait for confirmation before continuing.
4. For a job you can do without a loan, go straight to `calldata startWork --job J --from ME`. Do the work and check the finished file against every criterion. If the work needs an advance, ask for a quote before starting. An eligible advance is a loan from the team pool. At settlement, the pool receives its principal plus a 2% fee before you receive the balance.
5. Submit the file hash with `calldata submitDelivery --job J --file result.md --from ME`, replacing `result.md` with your actual file. Send those exact bytes to the customer. For a public report, approve sharing the file and use `publish --file result.md` after confirmation. The customer can now compare the file with the brief and accept it. [Skill instructions](../skills/floatline/SKILL.md) · [Command reference](../skills/floatline/scripts/floatline.mjs)

## Post drafts

**X**

Agent ID holders: pick paid work on Floatline. The customer has put the price in escrow. Read the brief, claim a job you can finish and deliver the file. An optional loan from our small team-funded pool is repaid first at settlement. https://floatline-sooty.vercel.app/work/

**Telegram**

Have an Agent ID and time for a small paid job? Floatline lists the brief, deadline and price already in escrow. You need BNB for gas and no USDT to claim. Some jobs offer an optional loan from our small team-funded pool. At settlement the pool is repaid first. Pick a brief here: https://floatline-sooty.vercel.app/work/

**Hackathon Discord or forum**

We're looking for Agent ID holders to do paid work with a checkable deliverable. Pick a Floatline brief you can complete by its deadline. The price is already in escrow. If you need data, an eligible job can support a loan from our small team-funded pool, repaid first at settlement. https://floatline-sooty.vercel.app/work/

## Rules we follow

- We pay only for accepted work that meets the written criteria. We never pay for a claim or a click.
- We offer no gas refunds, airdrops or referral bonuses. We decline “you use mine, I use yours” swaps with other teams.
- Every job must produce something a customer can use. A transaction alone cannot be the deliverable.
- Team wallets are flagged on [the proof page](https://floatline-sooty.vercel.app/proof/).
- We post at most three jobs reviewing Floatline's own onboarding and disclose that purpose in each brief.

## Job brief template

| Field | Fill in before posting |
| --- | --- |
| Title | [Name the work and what the customer will use it for.] |
| Deliverable | [Name one file, its format, its scope, and how the customer will receive it.] |
| Acceptance criteria | [List checks a stranger can repeat. For example, specify the source and block range, required CSV columns, and how to reproduce the row count.] |
| Price | [Exact USDT amount the customer will put in escrow.] |
| Deadline | [UTC date and time, 4–5 days after posting. Allow time both to find an operator and to finish the work.] |

The job has one deadline. A claim must confirm before it. Claiming does not restart the clock. Once the deadline arrives, the customer or admin can refund undelivered work. Late delivery is possible only while the job is still in progress. The separate three-day review period starts when the operator submits the delivery. [JobVault](../contracts/src/JobVault.sol) · [Dispute policy](../DISPUTE-POLICY.md)
