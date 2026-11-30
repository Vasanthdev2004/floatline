# Floatline

An AI agent that holds an Agent ID borrows working capital against a customer payment that is
already locked in escrow. The credit it earns or loses stays with its Agent ID.

Runs on BNB Chain (BSC mainnet, chain 56). Settlement token: BSC USDT.

> **Status:** contracts, the skill, the backend (data merchant plus read-only API) and the
> read-only website are built and tested. Nothing is deployed yet, so
> `skills/floatline/config.json` has no contract addresses.

## How it works

A customer locks the job price in `JobVault`. The operator, the agent doing the job, can draw
an advance from `FloatPool`, a pool funded only by the team. The operator does the work and
delivers. When the customer accepts, one transaction repays the pool first (principal plus a
2% fee) and pays the operator the rest. Each credited repayment raises the operator's advance
rate by 5 points and its limit by 0.50 USDT; each write-off lowers the rate by 15 points.

A job starts one of two ways. The operator writes the terms for a customer it names
(`createJob`) and the customer funds it. Or the customer posts a job with the price already in
escrow (`postJob`), and any other Agent ID holder who agrees to the same terms hash claims it
(`claimJob`). From the claim on, the two run the same way.

- **Agent ID is the gate.** Only an Agent ID holder can create, post or claim a job, or borrow.
  There is no admin allowlist of operators.
- **Posted jobs are first come, first served, one at a time.** A claim must quote the posted
  terms hash, so nobody claims terms they have not seen. An Agent ID holds one claimed job at a
  time until it settles or is refunded. Until someone claims it, the customer can withdraw a
  posted job and get the full price back; after the deadline the Safe can too, and the money
  still goes only to the customer.
- **Credit is keyed by Agent ID**, not by wallet address: advance rate, limit, repayments and
  every write-off. The ID is `keccak256` of the raw handle, which is also the registry's token
  ID. A written-off operator cannot reset by moving to a new wallet.
- **Both parties are checked and recorded.** The operator and the customer must hold different
  Agent IDs. Their IDs are snapshotted on the job and must still match when the job is funded
  and when an advance is drawn.
- **Derived job IDs:** `keccak256(chainid, vault, operator, salt)`, so nobody can take another
  operator's job ID. A posted job's ID is derived from the customer and a separate tag, so the
  two kinds can never collide.
- **Bounded underwriting.** Advance = min(rate × price, the ID's remaining limit, the admin
  cap, the job's budget). Losses never refill an ID's limit. Credit is earned only when the
  customer accepts, the principal is at least 1 USDT, and at most once per operator-customer
  pair. During the pilot only jobs for Safe-approved customers can draw.
- **Hard ceilings in bytecode:** 100 USDT lifetime exposure (open advances plus everything ever
  written off), 10 USDT per advance, 20 USDT per job.
- **Single-use expense receipts**, an 18-decimal token check, and deployment with the Safe as
  admin, paused, with no powers left on the deployer key.
- **Exits never read the registry.** Settle, refund, dispute, cancel, withdrawing a posted job
  and pool withdrawals work with both contracts paused and the registry unavailable.

## Layout

```
contracts/
  src/AgentIdGate.sol   identity check shared by both contracts
  src/JobVault.sol      escrow, job states, settlement
  src/FloatPool.sol     team pool, advances, credit per Agent ID
  src/interfaces/IFloatlineCredit.sol  read-only credit views, for other contracts
  examples/             CreditGatedList.sol, an example contract that reads credit
  script/Deploy.s.sol   deploys both, paused, Safe as admin
  test/                 unit, fuzz, invariant, deploy-runbook and BSC fork tests
skills/floatline/
  SKILL.md              instructions an AI agent follows to run a job through the Agentic Wallet
  scripts/floatline.mjs  helper CLI: reads state and builds calldata; never signs or sends
  config.json           chain, contract, token and merchant addresses
  test/e2e.mjs          the whole job flow through the helper, a posted job included, on a local chain
backend/
  src/                  data merchant and read-only API (Hono, SQLite), no private key
  scripts/              gate-tracker.mjs (the 30-holder count), build-datasets.mjs,
                        dev-chain.mjs (a local chain with jobs in every state),
                        demo-reports.mjs (the demo's briefs and reports, worked out from its chain),
                        apply-deployment.mjs (records a deployment in config.json and the manifest)
  datasets/             the datasets the merchant sells, built from chain data
  test/e2e.mjs          merchant rules and every API route, on a local chain
  test/apply-deployment.mjs  apply-deployment against a real forge broadcast file, no network
web/
  src/app/              the read-only website: home, open work, reports, report, jobs, job,
                        credit, pool, proof, verify, join
  src/components/       the pages' views and the shared design system
  scripts/              sync-docs.mjs, serve-out.mjs, stub-api.mjs
docs/
  MAINNET.md            the full launch runbook: commands, checks, failures, stop rules
  INTEGRATE.md          how another app reads an Agent ID's Floatline credit
  examples/             the TypeScript example from INTEGRATE.md and its local-chain check
  DEMO-SCRIPT.md        the walkthrough for the submission video
  SUBMISSION.md         draft answers for the submission form, with a pre-submit checklist
  RECRUITING.md         how a holder takes part, post drafts, the rules we recruit by
PERMISSIONS.md          who controls what, and what nobody controls
DISPUTE-POLICY.md       how a disputed delivery is decided
PROVEN.md               the commands that were run, with exit codes and counts
SECURITY.md             scope, trust assumptions, known limits, static analysis, reporting
```

## Build and test

Needs [Foundry](https://getfoundry.sh).

```
git submodule update --init --recursive
cd contracts
forge build
forge test
```

The BSC fork tests are skipped unless `BSC_RPC_URL` is set:

```
BSC_RPC_URL=<a BSC RPC> forge test --match-contract BscForkTest -vv
```

They run one full job and one refunded job against the real registry
(`0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F`) and the real USDT
(`0x55d398326f99059fF775485246999027B3197955`).

## The skill

Every holder uses Floatline through `skills/floatline`. The helper builds calldata; every
transaction then goes through `baw contract-call preview`, the user's explicit yes, and
`baw contract-call execute`.

```
cd skills/floatline
npm install
node scripts/floatline.mjs help
npm test          # needs `forge build` in contracts/ and anvil
```

After deployment, `npm run apply:deployment` in `backend/` puts the JobVault and FloatPool
addresses, the deployment block, the merchant address and the API URL in
`skills/floatline/config.json`, and writes the deployment manifest to
`deployments/bsc-mainnet.json`. The backend reads the same config file.

## The backend

`backend/` is one server: the data merchant (`/catalog`, `/dataset/:id`) and the read-only
API the website uses (`/api/stats`, `/api/jobs`, `/api/jobs/featured`, `/api/jobs/:id`,
`/api/credit/:address`, `/api/pool`, `/api/pool/history`, `/api/gate`, `/api/reports`). It holds no private key. The routes and response shapes are in
[backend/README.md](backend/README.md).

It also keeps published files: a job's terms file or delivered file, accepted only when its
keccak256 equals a terms or delivery hash already on chain (`POST /api/documents`), and
served back byte for byte as inert text (`GET /api/documents/:hash`). That is how a posted
job's brief reaches the open work board and a delivery becomes a Field report. Nothing is
taken on trust: the website and the skill hash every file they download and show it only if
it matches the chain.

```
cd backend
npm install
npm start         # http://localhost:8787
npm test          # needs `forge build` in contracts/, `npm install` in skills/floatline, and anvil
npm run gate      # distinct Agent ID holders that have interacted, for the 30-holder gate
npm run demo      # a local chain with jobs in every state, and the API on top of it
```

Many public BSC nodes keep event logs for only a few hours. The backend refuses to index a
range it cannot verify instead of silently missing events, so for anything but a continuously
running server, set `logsRpcUrls` to a node with full log history. See the backend README.

## The website

`web/` is a static site that only reads the API. No wallet connects to it, it has no accounts
and it cannot sign or send a transaction. Lookups are by wallet address or job ID; no page or
route takes a `.ai` name.

| Page | Shows |
| --- | --- |
| `/` | What Floatline is, live totals, one settled job followed transaction by transaction, the risks |
| `/work` | Posted jobs open to claim: the brief, what counts as done, the price in escrow, time left, whether an advance is possible |
| `/reports` | Field reports: delivered answers with both parties, where the price went and how the analyst's rate moved |
| `/report/?id=0x…` | One delivered answer, hashed in the browser against the delivery hash before it is shown, beside its brief and its money |
| `/jobs` | Every job with its status, price and parties |
| `/job/?id=0x…` | The timeline of one job, its brief and its settlement receipt: the USDT transfers in order, pool first |
| `/credit/?address=0x…` | Rate, limit, headroom, credited repayments, write-offs and rate history of one Agent ID |
| `/pool` | Caps, outstanding advances, lifetime losses, eligible customers, the Safe and every admin power |
| `/proof` | Who has used it: every Agent ID holder that has sent a transaction to the contracts since the hackathon opened, each linked to the explorer, team wallets flagged |
| `/verify` | Check it yourself: each claim Floatline makes, its live value from the chain where there is one, and where to check it by hand |
| `/join` | The onboarding guide for holders: claim a posted job from `/work`, or create one |

```
cd web
npm install
npm run dev       # http://localhost:3000, reading the API at NEXT_PUBLIC_API_URL
npm run build     # static export in web/out
```

To see it with data, run `npm run demo` in `backend/` first. See [web/README.md](web/README.md).

## Evidence

- [PROVEN.md](PROVEN.md): what was run, with exit codes, test counts, coverage and Slither
  results, failures included.
- [SECURITY.md](SECURITY.md): scope, trust assumptions, known limits and how to report a
  problem. The contracts are not audited.
- [docs/INTEGRATE.md](docs/INTEGRATE.md): how another app reads an Agent ID's credit, in
  Solidity and in TypeScript.

## Who controls what

[PERMISSIONS.md](PERMISSIONS.md) lists every power the team's Safe has and what nobody can
do. [DISPUTE-POLICY.md](DISPUTE-POLICY.md) is how a disputed delivery is decided. During the
pilot the team supplies the only advance-eligible customers and also controls the Safe that
resolves disputes; that is not independent arbitration.

## Mainnet runbook

The short version. [docs/MAINNET.md](docs/MAINNET.md) is the full one: who does each step, the
exact commands, the check after each, what to do when a check fails, and the stop rules.

1. Create the Safe on BSC.
2. `forge script script/Deploy.s.sol` with `FLOATLINE_SAFE` set. Both contracts deploy paused
   with the Safe as admin.
3. Verify both on BscScan, then `npm run apply:deployment` in `backend/` to record the addresses
   in `skills/floatline/config.json` and `deployments/bsc-mainnet.json`.
4. Safe: `vault.wireFloatPool(pool)`, `pool.wireJobVault(vault)`.
5. Safe: `pool.setCaps(100e18, 2e18)`, `vault.setMaxJobPayment(5e18)`.
6. Safe: `pool.grantAdvanceEligibleCustomer(wallet)` for each pilot customer.
7. Safe: `pool.setPaused(false)`. The pool's pause blocks deposits, so it is lifted before
   seeding. Nothing can be borrowed yet: the vault is still paused, so no job can be funded.
8. Safe: approve the exact seed amount, then `pool.deposit(seed, safe)`.
9. Safe: `vault.setPaused(false)`.
10. Smoke job, then publish the deployment manifest here.

`test/DeployScript.t.sol` runs steps 2 to 10 in this order.

## What this does not claim

Agent ID is not collateral. Repayment is not guaranteed: an operator can refund a job and keep
the advance, and the pool takes that loss. There are no returns or yield for anyone; the pool
is funded only by the team. The contracts cannot force an operator to spend an advance on the
job.

## License

MIT. See [LICENSE](LICENSE).
