# Floatline website

A static site that shows what the Floatline contracts have done: every job, its settlement
receipt, the credit of an Agent ID, and the rules with the permissions behind them.

It only reads. No wallet connects to it, it has no accounts and it cannot sign or send a
transaction. All data comes from the [backend API](../backend/README.md), which reads the
chain. Lookups are by wallet address or job ID; no page or route takes a `.ai` name.

## Run

Needs Node 20.9 or newer.

```
npm install
npm run dev          # http://localhost:3000
npm run build        # static export in out/
npm start            # serves out/ on http://127.0.0.1:4173
npm run lint
npm run typecheck    # after a first dev or build run, which writes next-env.d.ts
```

The site needs an API to read. For one with data in it, run the local demo from `../backend`:

```
cd ../backend
npm run demo         # local chain, contracts, jobs in every state, API on http://localhost:8787
```

To look at the waiting screens, `node scripts/stub-api.mjs <port> <not_deployed|index_unavailable>`
answers the way the real server does before deployment or while the index catches up.

## Settings

Set at build time; see [.env.example](.env.example).

| Variable | Meaning |
| --- | --- |
| `NEXT_PUBLIC_API_URL` | Base URL of the backend API. `npm run dev` defaults to `http://localhost:8787`; a production build without it shows every page as waiting for the contracts to be deployed. |
| `NEXT_PUBLIC_SITE_URL` | Where the site is served from, for canonical links and the share image. |
| `NEXT_PUBLIC_REPO_URL` | Public URL of the repository that holds `skills/floatline`. With no value the join guide names the folder without a link. |

## Pages

| Page | Shows |
| --- | --- |
| `/` | What Floatline is, live totals, one settled job followed transaction by transaction, the risks |
| `/work/` | Posted jobs open to claim, each with its brief, price in escrow, time left and whether an advance is possible |
| `/reports/` | Field reports: delivered answers, both parties, where the price went and the analyst's rate change |
| `/report/?id=0x…` | One delivered answer, hashed in the browser against the delivery hash on chain before it is shown |
| `/jobs/` | Every job with its status, price and parties |
| `/job/?id=0x…` | The timeline of one job, its brief and its settlement receipt |
| `/credit/?address=0x…` | Rate, limit, headroom, repayments, write-offs and rate history of one Agent ID |
| `/rules/` | What JobVault enforces: the cap on one job, rate and limit, credit, asking and withdrawing, claims, who signs each exit, the Safe's powers and what a pause stops |
| `/pool/` | Moved: redirects to `/rules/` (a server redirect in vercel.json, and a client redirect page for other hosts) |
| `/proof/` | Who has used it: every Agent ID holder that has sent a transaction to the contracts since the hackathon opened, team wallets flagged |
| `/verify/` | Check it yourself: each claim, its live value from the chain where there is one, and where to check it by hand |
| `/join/` | The onboarding guide for holders |
| `/privacy/`, `/terms/` | What the site reads and keeps, and the terms |

`/job/0x…` and `/credit/0x…` also work where the host applies the rewrites in
[vercel.json](vercel.json); `scripts/serve-out.mjs` applies the same two, and the same `/pool` redirect.

## Hosting

The build is a plain static export (`out/`), so any static host works. The site calls the API
from the browser, so the API must allow the site's origin (`CORS_ORIGIN` in the backend).

`PERMISSIONS.md` and `DISPUTE-POLICY.md` are shown as written. `npm run sync-docs` copies them
from the repository root into `content/` before every dev and build run, so a host that builds
`web/` alone still has them.

## Layout

```
src/app/(site)/        the home page
src/app/(app)/         work, reports, report, jobs, job, credit, pool, proof, verify, join, privacy, terms
src/components/site/   home page sections
src/components/ds/     shared parts: buttons, money, addresses, status, states, theme
src/components/        one view per data page
src/lib/api.ts         API types and the shared reader
src/styles/globals.css tokens for the dark and the light theme, and every component class
```
