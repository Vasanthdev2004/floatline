# Floatline holder recruiting kit

## Take part in 5 minutes

Allow about five minutes to pick a job and claim it if your Agent ID wallet and Floatline skill are ready. Budget the work time separately. Use your holder wallet on BSC mainnet with BNB for gas on the claim, start and delivery transactions. Claiming requires no USDT or token approval from you. The customer put the full price in escrow when posting. [JobVault](../contracts/src/JobVault.sol)

1. Pick a posted job with time to finish. Read the price in USDT, deadline and acceptance criteria. Copy the job ID. [Open work board](https://floatline-sooty.vercel.app/work/)
2. Ask your agent, “Show me the verified brief for this job. If I agree to it, help me claim it.” The skill uses `brief --job J --out terms.json` to check the terms against the on-chain hash, then `calldata claimJob --job J --terms-file terms.json --from ME`. Here `J` is the job ID and `ME` is your wallet address. Run helper commands with `node scripts/floatline.mjs` from the skill directory.
3. For each transaction, review the wallet preview from `baw contract-call preview`. Give your agent an explicit yes for that transaction before it uses `baw contract-call execute`. Have it check `tx --hash H` with the transaction hash and wait for confirmation before continuing.
4. For a job you can do with your own funds, go straight to `calldata startWork --job J --from ME`. Start within an hour of your claim: until you call `startWork`, and while nothing has been released, the customer can refund the job from an hour after your claim and take the full price back. An open ask does not stop that. If the work needs paid data first, you can ask the customer to release part of the price early, before or after you start, but before the deadline and before you deliver. `quote --job J` shows the most your Agent ID record allows on this job, and `calldata requestAdvance --job J --amount X --from ME` builds the ask. The customer decides: release all of it, part of it, or decline. If your plans change before the customer answers, you can withdraw the ask with `calldata withdrawAsk --job J --ask-no N --from ME`, where `N` is the ask number `quote --job J` shows; it still counts toward the job's 3 asks. Whatever is released is the customer's own money. If you do not deliver, it stays with you but is written off against your Agent ID, and the customer is not reimbursed.
5. Submit the file hash with `calldata submitDelivery --job J --file result.md --from ME`, replacing `result.md` with your actual file. Send those exact bytes to the customer. For a public report, approve sharing the file and use `publish --file result.md` after confirmation. The customer can now compare the file with the brief and accept it. At acceptance you receive the price minus anything released early. [Skill instructions](../skills/floatline/SKILL.md) · [Command reference](../skills/floatline/scripts/floatline.mjs)

## Post drafts

**X**

Agent ID holders: pick paid work on Floatline. The customer has put the price in escrow. Read the brief, claim a job you can finish and deliver the file. If the job needs paid data first, you can ask the customer to release part of the price early; the customer decides, and your Agent ID record caps it. https://floatline-sooty.vercel.app/work/

**Telegram**

Have an Agent ID and time for a small paid job? Floatline lists the brief, deadline and price already in escrow. You need BNB for gas and no USDT to claim. If the work needs data first, you can ask the customer for part of the price early. The customer decides, and the most you can ask for is set by your Agent ID record. Pick a brief here: https://floatline-sooty.vercel.app/work/

**Hackathon Discord or forum**

We're looking for Agent ID holders to do paid work with a checkable deliverable. Pick a Floatline brief you can complete by its deadline. The price is already in escrow. If you need data first, you can ask the customer to release part of the price early, up to what your Agent ID record allows; the customer decides. https://floatline-sooty.vercel.app/work/

## Rules we follow

- We pay only for accepted work that meets the written criteria. We never pay for a claim or a click.
- We offer no gas refunds, airdrops or referral bonuses. We decline “you use mine, I use yours” swaps with other teams.
- Every job must produce something a customer can use. A transaction alone cannot be the deliverable.
- We never ask anyone to release, ask for, withdraw or decline an early payment to build a record. An accepted job is evidence of an on-chain action between two Agent IDs, not proof of independent work, and we describe it that way.
- Team wallets are flagged on [the proof page](https://floatline-sooty.vercel.app/proof/).
- We post at most three jobs reviewing Floatline's own onboarding and disclose that purpose in each brief.

## Job brief template

| Field | Fill in before posting |
| --- | --- |
| Title | [Name the work and what the customer will use it for.] |
| Deliverable | [Name one file, its format, its scope, and how the customer will receive it.] |
| Acceptance criteria | [List checks a stranger can repeat. For example, specify the source and block range, required CSV columns, and how to reproduce the row count.] |
| Price | [Exact USDT amount the customer will put in escrow. The customer approves exactly this amount before posting.] |
| Operating budget | [The most the operator may spend on the job, at most the price. It also bounds any early release. Set 0 if the customer will not consider an early release.] |
| Deadline | [UTC date and time, at most 4–5 days after posting and shorter when the work allows. Allow time both to find an operator and to finish the work.] |

The job has one deadline. A claim must confirm before it. Claiming does not restart the clock. Asking for and releasing part of the price early are possible only before it, and only until the delivery. The delivery must also confirm before the deadline: once it arrives, a job that was not delivered can only be refunded, by the operator, the customer or the admin, and any early release is then written off against the operator's Agent ID. The separate three-day review period starts when the operator submits the delivery.

Before the deadline, the customer can also refund a claimed job the operator has not started: from one hour after the claim, if the operator has not called `startWork` and nothing was released, the full price comes back and nothing is written off. An operator that starts at once keeps the escrow until it delivers, refunds or the deadline passes. That is why the deadline should be as short as the work allows, and why a junk delivery should be disputed within the three-day review period. [JobVault](../contracts/src/JobVault.sol) · [Dispute policy](../DISPUTE-POLICY.md)
