# Floatline submission draft

Submit through the [official form](https://app.binance.com/uni-qr/user-survey/fb26d2bd25e04329b1ba77c7b3811d23) before Dec 9 at 08:00 UTC. The [announcement](https://www.binance.com/en/support/announcement/detail/95f5dbe0ea674a48a739b59e046648bf) asks for the project name, website, contract addresses, an Agent ID usage description, "other required materials" and a reward receiving address. Each team submits one project only. Replace the bracketed values with verified mainnet details before submitting.

| Documented field | Draft answer | Where to check |
| --- | --- | --- |
| Project name | Floatline | [README](../README.md) |
| Website | https://floatline-app.vercel.app/ | Check it against the `website` value in the [launch configuration](../skills/floatline/config.json). |
| Contract addresses | BSC mainnet, chain 56. JobVault `0xB963298DB304bd78803ecDcbf84E4f643C8DbA08`, the only Floatline contract: job escrow, early releases and the credit record of each Agent ID. | Match the entry in the [skill configuration](../skills/floatline/config.json) to the deployment manifest in the [README](../README.md). |
| How is Agent ID used? | Only holders can create, post or claim jobs, ask the customer to release part of a job's price early, or release it. JobVault records distinct customer and operator IDs on each job and checks the Agent ID registry when risk is taken on: creating, funding, posting or claiming a job, and asking for and releasing an early payment. Settlement, refunds, disputes, declines and withdrawals never read the registry, so a lapsed or changed Agent ID never blocks an exit. It caps every early release by the operator's Agent ID record: the least of the price times the record's rate, the ID's remaining limit, and the job's budget. Settlements and write-offs update that record per Agent ID, so a credited settlement can raise the next cap and a write-off lowers it. The record is keyed by the Agent ID, not by the wallet. | [JobVault](../contracts/src/JobVault.sol), [credit integration guide](INTEGRATE.md) |
| Reward receiving address | `0x49a501aE562ca2278968FfC3c36E4CE12e688576`, the builder's deployer wallet on BSC. Prizes are paid in USDC. | It is the Safe's only signer, read from `getOwners()` on chain 56. Check it against the wallet itself before submitting. |

## Other fields the form may ask for

The announcement lists only the fields above. Check the live form for additional prompts, required uploads and length limits. Use these answers if requested.

| Possible field | Draft answer | Where to check |
| --- | --- | --- |
| Award | Agent Application Innovation Award, if the proof page shows at least 30 holders at submission. Otherwise the Agent ID Ecosystem Pioneer Award. | The announcement: the Innovation Award needs at least 30 Agent ID addresses interacting with the submitted contracts during the Submission Period. The Pioneer Award has no threshold and ranks projects by interacting Agent ID addresses, transaction volume or number of transactions. A project receives at most one award. |
| Short description | A customer puts a job's price in escrow. The operator, an Agent ID holder, can ask the customer to release part of that price early, for example to buy data the job needs. The customer releases all of it, part of it or none, in its own transaction, and the contract caps the release by the operator's Agent ID record. The operator can withdraw an ask the customer has not answered. At settlement the operator receives the rest. If the operator walks away, the customer gets back what is still in escrow, the released amount is written off against the operator's Agent ID, and nobody reimburses the customer. A customer who posted a job can take the full price back an hour after the claim if the operator has not started and nothing was released. Floatline charges no protocol fee; each user pays BSC network gas. | [README](../README.md), [risk disclosure](../SECURITY.md) |
| Participation evidence | As of `<COUNT_TIME_UTC>`, `<HOLDER_COUNT>` distinct holder wallets sent successful transactions directly to JobVault that checked their Agent ID during the award window. Of these, `<TEAM_COUNT>` are the builder's own wallets, flagged as team wallets. See https://floatline-app.vercel.app/proof/. | [Proof view](../web/src/components/ProofView.tsx), [holder tracker](../backend/scripts/gate-tracker.mjs) |
| Public source and demo | Source code at https://github.com/Vasanthdev2004/floatline, deployed revision `7099d3032b90f00519fc3eeea7bb0338d169eb6a`. Demo video at `<VIDEO_URL>`, only if one is recorded: the announcement does not require one. | Git remote `origin`, [test evidence](../PROVEN.md), [demo script](DEMO-SCRIPT.md) |
| Admin and dispute handling | The admin Safe at `0xc395Ae9cd3B27061C3B18aFF5efb7a96019f4cA3` has one signer, the builder's deployer wallet, with a threshold of 1. It decides disputed deliveries, except on a job where it is itself the customer or the operator, which the contract refuses, and can pause new risk. It cannot release, ask, decline or withdraw an ask for anyone, and as admin it contributes no funds to another customer's job. The builder's other wallets, or the Safe itself when it holds an Agent ID, can post or take a job as an ordinary party with their own USDT. The proof page's holder count counts only transactions sent directly to JobVault, so a post sent through the Safe or another contract adds no holder to it; the page shows such a call in its separate "calls through another contract" total. A team wallet is flagged only on its holder row, so a team wallet whose only direct calls do not count, such as a refund, shows no flagged row. | [Permissions](../PERMISSIONS.md), [dispute policy](../DISPUTE-POLICY.md) |
| Team or contact details | Solo build. `<CONTACT>` if required. | No submission contact is published in the [README](../README.md). |

## Optional: community promotion

The announcement runs a separate Agent Ecosystem Promotion Award for original X posts about participating projects. The post must carry both #BinanceWalletHackathon and #AgenticWallet, and its link goes in the [campaign survey](https://app.binance.com/uni-qr/user-survey/ff6832f8d2984af289068c9450a3c98c), not in the project form.

## Pre-submit checklist

- [ ] Open the JobVault address on BscScan on chain 56. Confirm it has verified source and is the JobVault contract. Submit JobVault only.
- [ ] Match the address across BscScan, the README deployment manifest, the skill configuration, the site and this form.
- [ ] On submission day, read the mainnet count and team flags on `/proof/`. Record the UTC time. Count the distinct holders that sent successful direct transactions inside the window, Nov 18 at 08:00 UTC to Dec 9 at 08:00 UTC, 2026, and pick the award from that count.
- [ ] If a demo video is submitted, play it from its submitted URL in a signed-out browser. Check that the release and the settlement shown open on BscScan.
- [ ] Open the live product and the public repository signed out. Confirm the submitted revision matches the deployed contract and product.
- [ ] Check the Safe's address, signer addresses and threshold on chain. Confirm PERMISSIONS.md states the actual setup and discloses the admin's dispute role.
- [ ] Check that the form's text makes none of these claims: an Agent ID is collateral, repayment or the work is guaranteed, Floatline is the first of anything, or anyone gets a return.
- [ ] Replace all placeholders, check for additional fields in the live form and submit before Dec 9 at 08:00 UTC.
