# Floatline backend

One small server with two jobs:

- **Data merchant**: sells datasets for USDT paid by a plain transfer.
- **Read-only API**: everything the website shows, built from an index of the contracts'
  events plus a few live reads.

It holds no private key. It receives payments at a team wallet and reads the chain. Every
route is a `GET`.

## Run

Needs Node 22.5 or newer (it uses Node's built-in SQLite).

```
npm install
npm start            # http://localhost:8787
npm test             # needs `forge build` in ../contracts, `npm install` in ../skills/floatline, and anvil
npm run gate         # the 30-holder count, from the same index the API uses
npm run datasets     # rebuild datasets/ from live BSC data
npm run demo         # local chain + contracts + jobs in every state, API on :8787 (needs anvil)
npm run apply:deployment -- --broadcast ../contracts/broadcast/Deploy.s.sol/56/run-latest.json
node test/apply-deployment.mjs   # checks apply:deployment on a recorded broadcast file; no chain, no network
```

Chain and contract addresses come from `../skills/floatline/config.json`, the same file the
skill uses, so there is one place to set them after deployment. `npm run apply:deployment`
writes them there from forge's broadcast file, changing only those values, and writes the
manifest `../deployments/bsc-mainnet.json`; `--help` lists its options, and
[docs/MAINNET.md](../docs/MAINNET.md) is the launch runbook it belongs to. Server settings come
from the environment; see [.env.example](.env.example).

Before the contracts are deployed the server still runs: the merchant routes work once a
merchant address is set, and the `/api/*` routes answer `503 not_deployed`.

## Safe setup

Two scripts turn the Safe's setup steps (steps 4 to 9 of the mainnet runbook in the root
README) into files the owners sign, then read the result back from the chain. Neither one
signs or sends anything.

```
export BSC_RPC_URL=...   # read only; never put it in a file
npm run safe:batches -- --safe 0x.. --vault 0x.. --pool 0x.. --customers 0x..,0x.. --seed 60
npm run check:deployment -- --safe 0x.. --vault 0x.. --pool 0x.. --customers 0x..,0x.. --seed 60 --stage wired
npm run check:batches    # proves both on a local chain (port 8575); needs forge build and anvil
```

`safe:batches` writes two Safe{Wallet} Transaction Builder files to `safe-batches/` (`--out`
to change it). `batch-a.json` wires the two contracts, sets the caps (100 / 2 USDT) and the
5 USDT job cap, and approves each customer. `batch-b.json` unpauses the pool, approves exactly
the seed, deposits it for the Safe and unpauses the vault. Every transaction carries its
calldata, and each file carries the checksum the app checks on import. The script prints every
transaction (target, method, arguments, calldata) so the signers can compare it with the Safe
app before they sign. With `BSC_RPC_URL` set (or the variable `--rpc-env` names) it first
refuses unless the Safe and both contracts have code, both contracts use BSC USDT and the
Agent ID registry with the Safe as admin, the seed is within the pool's 100 USDT ceiling, and
every customer holds an Agent ID. It never writes an approve other than exactly the seed.
`--verify` checks files someone else wrote against the same flags instead of writing.

`check:deployment` prints a PASS / FAIL table and exits 1 on any FAIL: chain 56, code at all
three addresses, `asset()` and `registry()`, `admin()` and `pendingAdmin()`, `floatPool()` and
`jobVault()`, `maxTotalExposure()`, `maxAdvance()` and `maxJobPayment()`, each customer's
`advanceEligibleCustomer`, both pause flags, and once seeded, `totalAssets()` of at least the
seed and no USDT allowance left from the Safe to the pool. A queued cap raise fails unless
`--expect-cap-raise` is given. `--stage` is `deployed` (after `Deploy.s.sol`), `wired` (after
batch A), `seeded` (pool seeded, vault still paused) or `live` (after batch B, the default).

`check:batches` deploys the contracts with mock USDT and a mock registry on its own anvil, makes
a contract account the Safe, writes the batches, sends every transaction in them as that Safe
and runs `check:deployment` at each stage. It also expects the refusals (a seed above the
ceiling, a customer with no Agent ID, the wrong Safe, an unlimited or inexact approve) and a
FAIL on a cap lowered on purpose. It stops its anvil when it exits.

## Launch rehearsal on a BSC fork

```
npm run rehearse:fork    # needs Foundry (anvil and forge); about 30 seconds
```

It runs launch day, in runbook order, on a local anvil fork of BSC mainnet with the real USDT
and the real Agent ID registry, and ends with a PASS / FAIL summary (exit 1 on any FAIL):

1. Forks BSC 5 blocks behind the head on port 8570 (`REHEARSE_ANVIL_PORT`). Chain id stays 56.
2. Gives an unused address code and impersonates it as the Safe, and funds anvil's first dev
   account as the deployer.
3. Runs the unmodified `contracts/script/Deploy.s.sol` with `forge script --broadcast
   --unlocked`. Forge's broadcast, cache and build go to a temporary folder;
   `contracts/broadcast/Deploy.s.sol/56/`, where the real deploy records its addresses, is
   checked afterwards and put back if anything touched it.
4. Gives the Safe 60 USDT by writing the token's balance slot.
5. Picks two real Agent ID holders: `REHEARSE_CUSTOMER` and `REHEARSE_OPERATOR`, else the two
   in `contracts/test/BscFork.t.sol`, else recent holders from the registry's logs.
6. Writes both batches with `npm run safe:batches`, sends every transaction in each file from
   the Safe, and runs `npm run check:deployment` with `--stage wired`, then `--stage live`.
7. Runs one posted job: exact approve, `postJob`, `claimJob`, `requestAdvance`, `startWork`,
   `submitDelivery`, `acceptDelivery` (the advance comes before `startWork`, because the pool
   advances only on a Funded job). It checks that the pool's repayment comes before the
   operator's payment in the settlement receipt, that the operator's rate and limit moved as
   FloatPool's rules say, that every USDT allowance used is back to 0, and that a wallet with
   no Agent ID gets `AgentIdRequired` from `postJob`, `createJob` and `requestAdvance`.
8. Starts `src/server.mjs` on the fork on port 8571 (`REHEARSE_API_PORT`), with a temporary
   config and database, and checks that `/api/gate` counts exactly the two holders and not the
   Safe, that `/api/jobs` shows the job Accepted, and that its receipt has `poolPaidFirst: true`.

`BSC_RPC_URL` picks the node to fork (default `https://bsc-rpc.publicnode.com`: the fork needs
only recent state). BSC is only read, and no real key signs anything. The fork reads BSC
through a small relay inside the script that answers transaction-hash lookups itself, because
publicnode refuses a hash it does not know with HTTP 403 and anvil asks about its own
transactions while it mines them. anvil, the API and the temporary folder are removed when the
script exits, however it exits; `REHEARSE_KEEP_TEMP=1` keeps the folder.

## The RPC needs log history

**Read this before deploying.** Many public BSC nodes keep event logs for only a few hours and
answer older queries with an empty list, not an error. Measured on 27 Nov 2026:
`bsc-rpc.publicnode.com` served logs for roughly the last 3 to 5 hours. On 30 Nov 2026 it
served about the last 100,000 blocks (about 12 hours) and nothing 110,000 blocks back, so the
window moves.

`bsc-dataseed.bnbchain.org` refuses `eth_getLogs` outright: on 30 Nov 2026 it answered
`-32005 limit exceeded` even for a single block, while `eth_call` worked. That is why
`rpcUrls` in the config lists publicnode first: with the dataseed node first, every log query
spends a failed round trip before falling back.

What that means here:

- While the server runs continuously it stays seconds behind the chain, so a public node is
  enough.
- If the server is down for longer than the node's log window, or starts for the first time
  long after deployment, a public node cannot fill the gap.
- The indexer never skips a range it cannot verify. Before reading an old range it checks that
  the node really has logs there (USDT has transfers in every block). If not, it stops, the
  API answers `503 index_unavailable` with the reason, and `/health` shows `index.indexError`.
  Nothing is silently missed.

To be safe, set `logsRpcUrls` in the config (or `FLOATLINE_LOGS_RPC_URL`) to a provider
endpoint with full log history, and keep `data/floatline.sqlite` on a persistent disk.

## Merchant

| Route | Returns |
| --- | --- |
| `GET /catalog` | `{ chainId, token, payTo, minConfirmations, datasets: [{ id, title, description, priceUSDT, payTo }] }` |
| `GET /dataset/:id?tx=<hash>&payer=<address>` | `{ ok, id, title, priceUSDT, paidUSDT, payer, tx, logIndex, confirmations, receiptHash, repeat, dataset }` |

To buy: send the price in USDT to `payTo`, wait for 3 confirmations, then call `/dataset`.
The server reads the transaction's receipt and checks that it succeeded, that it contains a
USDT `Transfer` from `payer` to the merchant for at least the price, and that it is 3 blocks
deep. Each payment releases one dataset. Asking again for the same dataset with the same
payment returns it again (`repeat: true`), so a dropped response costs nothing; using it for
a different dataset is refused.

`receiptHash` is `keccak256(abi.encode(chainId, USDT, txHash, logIndex))`. The operator
records it with `JobVault.recordExpense`, and the skill's `receipt` command computes the same
value.

Errors are `{ ok: false, error, message }`:

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `bad_tx`, `bad_payer` | Malformed input. A name is never accepted where an address is needed. |
| 402 | `no_payment`, `underpaid`, `tx_failed` | The transaction does not pay for this dataset. |
| 404 | `unknown_dataset` | No such dataset. |
| 409 | `tx_not_found`, `not_enough_confirmations` | Too early; try again shortly. |
| 409 | `already_redeemed` | That payment was used for a different dataset. |
| 503 | `merchant_not_configured` | No merchant address set. |

Honest limits: a transaction hash is public, so anyone who knows it can fetch the dataset it
paid for. The check proves a payment happened; it is not access control. And nothing on-chain
makes an operator spend an advance here.

### Datasets

`npm run datasets` builds them from live chain data and writes `datasets/catalog.json`. Each
file states its window, its source blocks and its method.

| id | What | Needs |
| --- | --- | --- |
| `agent-id-claims` | Agent ID claims per day (or per hour) | log history |
| `agent-id-handle-lengths` | Distribution of handle lengths, counts only | log history |
| `bsc-network-activity-7d` | Blocks, block time, sampled transactions and gas use per day | block headers |
| `bsc-stablecoin-supply` | Supply of USDT, USDC, USD1 and U at one block | current state |
| `agent-id-registrations-window` | Every Agent ID claim since the hackathon opened, per day and per hour, busiest hours, handle lengths, and the exact query to reproduce one day. 1.50 USDT | full log history |

The two Agent ID datasets cover 7 full days only when built against a node with full log
history (`DATASET_RPC_URL`). Against a public node they cover the few whole hours the node can
prove, and their titles and notes say so. The files committed here were built that way.

`npm run datasets:window` builds `agent-id-registrations-window` (scripts/build-window-dataset.mjs) and adds
it to the catalog without touching the other entries. It is the one dataset priced above 1 USDT,
because it is the one that takes real work: thousands of log queries over the whole window. It
never writes a partial window: it refuses any node that does not serve logs at the window's first
block, before and after reading. Run it with `DATASET_RPC_URL` set to a keyed node with full
log history; public nodes are refused. `npm run datasets` keeps its entry when it rebuilds the rest.

## API for the website

All amounts are objects: `{ usdt: "1.50", exact: "1.5", wei: "1500000000000000000" }`. Use
`usdt` for display. Addresses come as `{ address, agentId, url }`, where `agentId` is the
`.ai` name or `null`. Times are ISO strings. Every response also carries `indexedThrough`
(block), `lastSyncAt` and `indexError`. Responses are cacheable for 15 seconds.

No route takes a name. Lookups are by address or job ID only.

### `GET /api/stats`

Headline numbers for the home page.

```
jobs: { total, byStatus: { Created, Funded, InProgress, Delivered, Accepted, Refunded, Cancelled } }
holdersInteracted: number
gate: { count, target, reached }
advances: { issued, repaid, writtenOff, principalIssued, principalRepaid, feesPaid, principalWrittenOff }
settledVolume: amount
pool: { capital, outstanding, lifetimeWrittenOff, reserve, lending, acceptingJobs }
```

### `GET /api/jobs?status=&party=&limit=&offset=`

`status`: `open`, `posted` or any job status. `party`: a 0x address (matches operator or customer).
Newest first; `limit` up to 200.

```
total, limit, offset
jobs: [{
  jobId, status, customer, operator,
  price, budget, expensesRecorded,
  termsHash, deliveryHash, deadline,
  createdAt, createdTx, createdTxUrl, deliveredAt, disputed, endedAt, endedTx, endedTxUrl,
  posted, claimedAt, claimedTx, claimedTxUrl,
  title,                      the brief's title once the terms file is published, else null
  advance: { status: "None" } | { status, principal, fee, rateBps },
  settlement: null | { poolRepaid, operatorNet, acceptedByCustomer, creditEarned }
}]
```

A posted job still waiting for a claim has status `Posted` and `operator: null`, and also
carries `claimable` (its deadline has not passed), `advanceEligibleCustomer` and `brief`
(below, or `null`).

### `GET /api/jobs/featured`

Returns `{ job, indexedThrough, lastSyncAt, indexError }`. The job has the same shape as a
job detail. The index selects the latest credited settlement, falling back to the latest
settlement with a repaid advance and then the latest settlement of any kind. An empty
settlement history returns `job: null`.

### `GET /api/jobs/:jobId`

Everything above for one job, plus:

```
operatorAgentIdHash, customerAgentIdHash
creditChange: null | { beforeBps, afterBps }
documents: {
  terms: null | { hash, size, publishedAt, url },
  delivery: null | { hash, size, publishedAt, url },
  brief: null | { title, deliverable, acceptanceCriteria: [string], priceUSDT, budgetUSDT }
}
timeline: [{ event, contract, at, block, logIndex, tx, txUrl, args }]
receipt: null | {
  kind: "settlement" | "refund", tx, txUrl, at,
  transfers: [{ order, logIndex, from, fromLabel, to, toLabel, amount }],
  poolPaidFirst: true | false | null
}
```

`receipt.transfers` are the USDT transfers inside the settlement transaction, in order, with
`JobVault`, `FloatPool`, `Operator` and `Customer` labelled. For a settled job with an advance
the first goes to the pool and the second to the operator; `poolPaidFirst` states that check.

`creditChange` comes from the credited settlement's rate event and the preceding rate for
the job's operator Agent ID. A first rate change uses the contract's starting rate. Equal
values mean the credited repayment left the rate unchanged at a bound.

### `GET /api/credit/:address`

```
address, url, hasAgentId
agentId, agentIdHash
rateBps, limit, headroom, outstanding, lostPrincipal
creditedRepayments, repayments, writeOffs, writeOffsAsCustomer, advanceEligibleAsCustomer
rateHistory: [{ rateBps, at, reason, tx, txUrl, jobId }]     // starts at 5000 "starting rate"
jobsAsOperator: [job], jobsAsCustomer: [job]
```

For an address with no Agent ID: `hasAgentId: false` and a `note`.

### `GET /api/pool`

```
floatPool: {
  address, url, paused, admin, pendingAdmin, pendingAdminAcceptableAt,
  capital, idle, outstanding, lifetimeWrittenOff, reserve, exposureUsed,
  caps: { maxTotalExposure, maxAdvance },
  queuedCapRaise: null | { maxTotalExposure, maxAdvance, executableAt },
  hardCeilings: { maxTotalExposure, maxAdvance },
  perId: { starterLimit, limitStep, maxLimit, minAdvance, minCreditPrincipal, pairCreditCap,
           startingRateBps, stepBps, penaltyBps, floorBps, capBps, feeBps }
}
jobVault: { address, url, paused, admin, pendingAdmin, pendingAdminAcceptableAt, escrowed, jobPrice: { min, max, hardCeiling }, reviewPeriodSeconds }
safe: { address, url, sameAdminOnBoth }
advanceEligibleCustomers: [{ address, agentId, url, since, tx, txUrl }]
token, registry
```

`perId` is the credit rule for one Agent ID, read from the FloatPool constants: the limit
starts at `starterLimit` and grows by `limitStep` per credited repayment up to `maxLimit`;
the rate starts at `startingRateBps`, gains `stepBps` per credited repayment and loses
`penaltyBps` per write-off, between `floorBps` and `capBps`. A repayment is credited only
when the advance was at least `minCreditPrincipal`, at most `pairCreditCap` times per
operator and customer pair. No advance is made under `minAdvance`.

The written permissions and dispute policy are in `../PERMISSIONS.md` and
`../DISPUTE-POLICY.md`.

### `GET /api/pool/history`

Every FloatPool event that moves money (`Deposited`, `Withdrawn`, `AdvanceIssued`,
`AdvanceRepaid`, `AdvanceWrittenOff`), oldest first, each with the pool's running totals
after it.

```
points: [{ at, block, event, jobId, tx, txUrl, amount, capital, outstanding, writtenOff }]
```

`amount` is the deposit, the withdrawal or the advance principal. The running totals are
replayed from the events alone, and the last point agrees with `/api/pool`.

### `GET /api/reports?limit=`

Field reports: jobs that are `Delivered`, `Accepted` or `Refunded` and whose delivered file is
published, newest delivery first; `limit` up to 200.

```
total
reports: [{ ...the job as in /api/jobs, brief, excerpt, creditChange }]
```

`excerpt` is the start of the file as plain text, from its `Answer` section when it has one.

### `POST /api/documents`

Publishes a job's terms file or delivered file. The body is the file's raw bytes, at most
256 KB. It is kept only if its keccak256 equals a `termsHash` or `deliveryHash` on a job in
the index (after one fresh sync); anything else is refused with `404 not_on_chain`, and a
larger body with `413 too_large`. Rate limited per IP address (`PUBLISH_LIMIT_PER_MINUTE`,
default 20).

```
ok, hash, kind: "terms" | "delivery", size, jobs: [jobId], alreadyPublished
```

### `GET /api/documents/:hash`

The published file, byte for byte: `application/json` for a terms file, `text/plain` for a
delivery, with `nosniff`, a sandboxing `Content-Security-Policy` and an immutable cache, so
another party's file never runs as a page. `404 not_published` when nobody has published it.
Readers should hash what they get; the website and the skill both do.

### `GET /api/gate`

The 30-holder gate: distinct Agent ID holders that sent at least one successful transaction
directly to JobVault or FloatPool inside the submission window.

```
chainId, count, target, reached
window: { start, end }, contracts, contractLinks
cumulativeByDay: [{ date, count }]
holders: [{ address, agentId, firstInteraction, transactions, url, team,
            firstTx, firstTxUrl, firstBlock, firstTxContract, agentIdCheckedAt }]
outsideTeam, sendersWithoutAgentId, holderLookupUnavailable, method
```

The sender is the `from` of the outer transaction, and only transactions whose `to` is JobVault
or FloatPool count. Calls routed through another contract (the Safe, a relayer, a smart-contract
wallet) have that contract as `to` and are not counted. A transaction is only in the index if it
emitted a Floatline event, and a reverted transaction emits none, so every counted transaction
succeeded. A failed call from a wallet with no Agent ID, like the one in the demo, is not counted.

Agent ID is read from the registry when the count is made, not as of the call, and cached for
up to 10 minutes (`agentIdCheckedAt`). A sender the registry has never answered for is counted in
`holderLookupUnavailable`, never in `sendersWithoutAgentId`, and is asked about again next time.
Each holder's `firstTx` is its first counted transaction: on the explorer its From is the
holder and its To is `firstTxContract`, so the list can be checked without this server.

### `GET /health`

`{ ok, chainId, contractsDeployed, merchantConfigured, datasets, index: { indexedThrough, lastSyncAt, indexError } }`

### Errors

`{ ok: false, error, message }` with `400` for malformed input, `404` for an unknown job,
`429` when rate limited, `503` with `not_deployed` or `index_unavailable`, and `500` with
`internal` if a chain read fails.

## Layout

```
src/server.mjs     routes
src/merchant.mjs   payment check and dataset release
src/indexer.mjs    event index: events, jobs, senders
src/api.mjs        the read API
src/documents.mjs  published terms and delivered files, kept only when a job carries their hash
src/chain.mjs      RPC clients, the log-history check, formatting
src/db.mjs         SQLite schema
src/config.mjs     config.json + environment
src/abi.mjs        the events and views the backend reads
scripts/           gate-tracker.mjs, build-datasets.mjs, dev-chain.mjs (the local demo),
                   demo-reports.mjs (the demo's briefs and reports), safe-batches.mjs,
                   check-deployment.mjs and check-batches-local.mjs (Safe setup),
                   setup-plan.mjs (the setup steps and numbers they share),
                   rehearse-fork.mjs (launch day on a BSC fork), and
                   apply-deployment.mjs (records a deployment in config.json and the manifest)
datasets/          catalog.json and the dataset files
test/e2e.mjs       the whole thing against a local chain
test/apply-deployment.mjs  apply-deployment against test/fixtures/deploy-broadcast-56.json,
                   a broadcast recorded on a local fork of BSC
```
