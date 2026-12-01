# Floatline submission draft

Use the four answers below for the Agent Application Innovation Award. Replace the bracketed values with verified mainnet details before submitting.

| Documented field | Draft answer | Where to check |
| --- | --- | --- |
| Project name | Floatline | [README](../README.md) |
| Website | https://floatline-sooty.vercel.app/ | The deployment URL was supplied by the team. Check it against the `website` value in the [launch configuration](../skills/floatline/config.json). |
| Contract addresses | BSC mainnet, chain 56. JobVault `0xB963298DB304bd78803ecDcbf84E4f643C8DbA08`, the only Floatline contract: job escrow, early releases and the credit record of each Agent ID. | Match the entry in the [skill configuration](../skills/floatline/config.json) to the deployment manifest in the [README](../README.md). |
| How is Agent ID used? | Only holders can create, post or claim jobs, ask the customer to release part of a job's price early, or release it. JobVault records distinct customer and operator IDs on each job and checks the Agent ID registry when risk is taken on: creating, funding, posting or claiming a job, and asking for and releasing an early payment. Settlement, refunds, disputes, declines and withdrawals never read the registry, so a lapsed or changed Agent ID never blocks an exit. It caps every early release by the operator's Agent ID record: the least of the price times the record's rate, the ID's remaining limit, and the job's budget. Settlements and write-offs update that record per Agent ID, so a credited settlement can raise the next cap and a write-off lowers it. The record is keyed by the Agent ID, not by the wallet. | [JobVault](../contracts/src/JobVault.sol), [credit integration guide](INTEGRATE.md) |

## Unknown fields to check in the form

The planning materials document only the four fields above. Check the live form for additional prompts, required uploads and length limits. Use these answers if requested.

| Possible field | Draft answer | Where to check |
| --- | --- | --- |
| Award | Agent Application Innovation Award | Team entry decision. The [holder tracker](../backend/scripts/gate-tracker.mjs) measures the participation requirement. |
| Short description | A customer puts a job's price in escrow. The operator, an Agent ID holder, can ask the customer to release part of that price early, for example to buy data the job needs. The customer releases all of it, part of it or none, in its own transaction, and the contract caps the release by the operator's Agent ID record. The operator can withdraw an ask the customer has not answered. At settlement the operator receives the rest. If the operator walks away, the customer gets back what is still in escrow, the released amount is written off against the operator's Agent ID, and nobody reimburses the customer. A customer who posted a job can take the full price back an hour after the claim if the operator has not started and nothing was released. Floatline charges no protocol fee; each user pays BSC network gas. | [README](../README.md), [risk disclosure](../SECURITY.md) |
| Participation evidence | As of `<COUNT_TIME_UTC>`, `<HOLDER_COUNT>` distinct holder wallets sent successful transactions directly to JobVault that checked their Agent ID during the award window. Of these, `<TEAM_COUNT>` are flagged as team wallets. See https://floatline-sooty.vercel.app/proof/. | [Proof view](../web/src/components/ProofView.tsx), [holder tracker](../backend/scripts/gate-tracker.mjs) |
| Public source and demo | Source code at https://github.com/Vasanthdev2004/floatline, deployed revision `7099d3032b90f00519fc3eeea7bb0338d169eb6a`. Demo video at `<VIDEO_URL>`. | Git remote `origin`, [test evidence](../PROVEN.md), [demo script](DEMO-SCRIPT.md) |
| Admin and dispute handling | The team Safe at `0xc395Ae9cd3B27061C3B18aFF5efb7a96019f4cA3` has one signer, with a threshold of 1. It decides disputed deliveries, except on a job where it is itself the customer or the operator, which the contract refuses, and can pause new risk. It cannot release, ask, decline or withdraw an ask for anyone, and as admin it contributes no funds to another customer's job. A team wallet, or the Safe itself when it holds an Agent ID, can post or take a job as an ordinary party with its own USDT. The proof page's holder count counts only transactions sent directly to JobVault, so a post sent through the Safe or another contract adds no holder to it; the page shows such a call in its separate "calls through another contract" total. A team wallet is flagged only on its holder row, so a team wallet whose only direct calls do not count, such as a refund, shows no flagged row. | [Permissions](../PERMISSIONS.md), [dispute policy](../DISPUTE-POLICY.md) |
| Team or contact details | `<TEAM_NAME>`, `<TEAM_CONTACT>` if required. Confirm both with the submitter. | No submission contact established in the [README](../README.md). |

## Pre-submit checklist

- [ ] Open the JobVault address on BscScan on chain 56. Confirm it has verified source and is the JobVault contract. Submit JobVault only.
- [ ] Match the address across BscScan, the README deployment manifest, the skill configuration, the site and this form.
- [ ] On submission day, read the mainnet count and team flags on `/proof/`. Record the UTC time and confirm at least 30 distinct holders sent successful direct transactions inside the window, Nov 18 at 08:00 UTC to Dec 9 at 08:00 UTC, 2026.
- [ ] Open the live product and play the video from its submitted URL in a signed-out browser. Check that the release and the settlement shown open on BscScan.
- [ ] Open the public repository signed out. Confirm the submitted revision matches the deployed contract and product.
- [ ] Check the Safe's address, signer addresses and threshold on chain. Confirm PERMISSIONS.md states the actual setup and discloses the team's dispute role.
- [ ] Check that the form's text makes none of these claims: an Agent ID is collateral, repayment or the work is guaranteed, Floatline is the first of anything, or anyone gets a return.
- [ ] Replace all placeholders, check for additional fields in the live form and submit before Dec 9 at 08:00 UTC.
