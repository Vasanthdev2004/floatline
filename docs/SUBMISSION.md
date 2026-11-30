# Floatline submission draft

Use the four answers below for the Agent Application Innovation Award. Replace the bracketed values with verified mainnet details before submitting.

| Documented field | Draft answer | Where to check |
| --- | --- | --- |
| Project name | Floatline | [README](../README.md) |
| Website | https://floatline-sooty.vercel.app/ | The deployment URL was supplied by the team. Check it against the `website` value in the [launch configuration](../skills/floatline/config.json). |
| Contract addresses | BSC mainnet, chain 56. JobVault (job escrow) `<JOBVAULT_ADDRESS>`. FloatPool (team-funded advance pool) `<FLOATPOOL_ADDRESS>`. | Match both entries in the [skill configuration](../skills/floatline/config.json) to the deployment manifest in the [README](../README.md). |
| How is Agent ID used? | Only holders can create, post or claim jobs, or borrow for a funded job. JobVault records distinct customer and operator IDs. FloatPool tracks repayments and write-offs by operator ID. A qualifying repayment can raise the next advance rate and limit. A write-off reduces borrowing capacity. The record is keyed by the Agent ID, not by the wallet. | [JobVault](../contracts/src/JobVault.sol), [FloatPool](../contracts/src/FloatPool.sol), [credit integration guide](INTEGRATE.md) |

## Unknown fields to check in the form

The planning materials document only the four fields above. Check the live form for additional prompts, required uploads and length limits. Use these answers if requested.

| Possible field | Draft answer | Where to check |
| --- | --- | --- |
| Award | Agent Application Innovation Award | Team entry decision. The [holder tracker](../backend/scripts/gate-tracker.mjs) measures the participation requirement. |
| Short description | A customer puts a job's price in escrow. An operator that needs data to do the work can draw an advance on that job from a small team-funded pool. At settlement the pool receives principal plus a 2% fee on the loan, then the operator receives the balance. If the job is refunded with a loan outstanding, the pool takes the loss. | [README](../README.md), [risk disclosure](../SECURITY.md) |
| Participation evidence | As of `<COUNT_TIME_UTC>`, `<HOLDER_COUNT>` distinct holder wallets sent successful transactions directly to JobVault or FloatPool during the award window. Of these, `<TEAM_COUNT>` are flagged as team wallets. See https://floatline-sooty.vercel.app/proof/. | [Proof view](../web/src/components/ProofView.tsx), [holder tracker](../backend/scripts/gate-tracker.mjs) |
| Public source and demo | Source code at https://github.com/Vasanthdev2004/floatline, deployed revision `<DEPLOYED_COMMIT>`. Demo video at `<VIDEO_URL>`. | Git remote `origin`, [test evidence](../PROVEN.md), [demo script](DEMO-SCRIPT.md) |
| Admin and dispute handling | The team Safe at `<SAFE_ADDRESS>` requires `<THRESHOLD>` of `<SIGNER_COUNT>` signers. The team supplies the pilot's advance-eligible customers and its Safe decides disputed deliveries. | [Permissions](../PERMISSIONS.md), [dispute policy](../DISPUTE-POLICY.md) |
| Team or contact details | `<TEAM_NAME>`, `<TEAM_CONTACT>` if required. Confirm both with the submitter. | No submission contact established in the [README](../README.md). |

## Pre-submit checklist

- [ ] Open both addresses on BscScan on chain 56. Confirm each has verified source and points to its named contract. Submit JobVault and FloatPool only.
- [ ] Match both addresses across BscScan, the README deployment manifest, the skill configuration, the site and this form.
- [ ] On submission day, read the mainnet count and team flags on `/proof/`. Record the UTC time and confirm at least 30 distinct holders sent successful direct transactions inside the window, Nov 18 at 08:00 UTC to Dec 9 at 08:00 UTC, 2026.
- [ ] Open the live product and play the video from its submitted URL in a signed-out browser. Check that the settlement shown opens on BscScan.
- [ ] Open the public repository signed out. Confirm the submitted revision matches the deployed contracts and product.
- [ ] Check the Safe's address, signer addresses and threshold on chain. Confirm PERMISSIONS.md states the actual setup and discloses the team's dispute role.
- [ ] Replace all placeholders, check for additional fields in the live form and submit before Dec 9 at 08:00 UTC.
