# Floatline backend

One small server with two jobs:

- **Data merchant**: sells datasets for USDT paid by a plain transfer.
- **Read-only API**: everything the website shows, built from an index of JobVault's events
  plus a few live reads.

Floatline is one contract, JobVault. It escrows each job's price, and its customer can release
part of that escrow to the operator early when the operator asks. There is no pool and no
other contract to follow.

The server holds no private key. It receives dataset payments at a team wallet and reads the
chain. Every route is a `GET` except `POST /api/documents`, which keeps a file only if a hash on
chain already names it.

## Run

Needs Node 22.5 or newer (it uses Node's built-in SQLite).

```
npm install
npm start            # http://localhost:8787
npm test             # needs `forge build --skip test` in ../contracts, `npm install` in ../skills/floatline, anvil and forge
npm run gate         # the 30-holder count, from the same index the API uses
npm run datasets     # rebuild datasets/ from live BSC data
npm run demo         # local chain + JobVault + jobs in every state, API on :8787 (needs anvil)
npm run apply:deployment -- --broadcast ../contracts/broadcast/Deploy.s.sol/56/run-latest.json
node test/apply-deployment.mjs   # checks apply:deployment on a recorded broadcast file; no chain, no network
```

Chain and contract addresses come from `../skills/floatline/config.json`, the same file the
skill uses, so there is one place to set them after deployment. The backend reads `jobVault`,
`usdt` and `registry` from it; a leftover `floatPool` key is ignored. `npm run
apply:deployment` writes the addresses there from forge's broadcast file, changing only those
values, and writes the manifest `../deployments/bsc-mainnet.json`; `--help` lists its options,
and [docs/MAINNET.md](../docs/MAINNET.md) is the launch runbook it belongs to. Server settings
come from the environment; see [.env.example](.env.example).

Before JobVault is deployed the server still runs: the merchant routes work once a merchant
address is set, and the `/api/*` routes answer `503 not_deployed`.

The index schema is versioned. A database written by an older version is rebuilt from the chain
on the next start: its event, job and sender tables are dropped and re-read from the deployment
block. Published documents and dataset redemptions are kept.

The index reads up to the chain's finalized block when the node reports one (BSC does), and
otherwise up to `INDEX_CONFIRMATIONS` (default 2) blocks behind the head. `INDEX_FINALITY` picks
the rule: `auto` (default) uses the finalized block unless the node is a local dev chain (anvil,
Hardhat, Ganache, whose finalized tag is made up), `finalized` uses it whenever the node answers
the tag, and `confirmations` never does. Staying behind the head makes a reorg of indexed blocks
unlikely, not impossible, so the index saves the hash of the last block it read and checks it on
every sync. If that block has left the chain, it deletes every row from the last 64 blocks,
rebuilds the jobs those rows touched from the events that remain (their state, their whole
negotiation including withdrawn asks, and the reason of a refund), and reads the blocks again. A
reorg deeper than that is not detected.

### The local demo

`npm run demo` starts anvil, deploys mock USDT, a mock Agent ID registry and JobVault, sets the
job cap and unpauses (the whole setup: no seed, no wiring, no allow-list), and runs 24 jobs.
Every approval in it is for the exact amount the next call pulls. Between them the jobs cover
every job state and every way an ask can end:

- released in full, then accepted, with credit;
- declined with a suggestion, asked again at that figure, released, accepted, with credit;
- a cash counter: part of the ask released, then settled after the review period, no credit;
- a plain decline, then accepted with nothing released early;
- released, then walked away from: refunded by the operator and written off, with a rate cut;
- released and accepted by a customer that already gave this operator its one credit;
- an ask that lapsed at delivery, one that lapsed at the job's deadline, one replaced by a
  second ask and still open, and a release on a job still in progress;
- an ask the operator withdrew, then a second, smaller ask, released and accepted;
- a posted job claimed and never started, refunded in full by its customer more than an hour
  after the claim (an idle-claim refund: one dropped claim on the operator's record);
- a posted job claimed last of all and not started, 20 minutes into the hour after which its
  customer could take the price back (`negotiation.idleClaimRefund` counts down on it). The
  demo chain's clock ends at the wall clock when the demo starts serving, then mines no blocks
  while it idles, so that clock stands still until something is sent.

Every job has a published brief, every delivered job a report worked out from the demo chain's
own events (`scripts/demo-reports.mjs`), and most moves a published note; one note is left
unpublished on purpose. `ANVIL_PORT` and `PORT` move it off 8545 and 8787. Nothing in it is on a
real network.

## Safe setup

JobVault's constructor leaves it paused with no job cap. The Safe makes it live with two
transactions and nothing else: `setMaxJobPayment` (the per-job price cap, from 2 to 20 USDT;
5 USDT at launch) and then `setPaused(false)`, which refuses while the cap is unset. There is
no seed to deposit, no second contract to wire and no customer allow-list: any Agent ID
holder can use JobVault, and every early release comes out of the customer's own escrow.

`npm run safe:batches`, `npm run check:deployment` and `npm run check:batches` turn the setup
into Safe{Wallet} Transaction Builder files, read the result back from the chain, and prove
both on a local chain. None of them signs or sends anything; the Safe owners confirm each
transaction in their own wallets. `--help` on each lists its flags, and the mainnet runbook
says when to run them.

```
npm run safe:batches -- --safe 0x.. --vault 0x..      # writes safe-batches/1-setMaxJobPayment.json
                                                       #    and safe-batches/2-setPaused-false.json
npm run check:deployment -- --vault 0x.. --safe 0x.. --stage deployed   # straight after the deploy
npm run check:deployment -- --vault 0x.. --safe 0x.. --stage capped     # after transaction 1
npm run check:deployment -- --vault 0x.. --safe 0x.. --stage live       # after transaction 2
npm run check:batches                                  # local proof of both scripts (port 8575)
```

- `safe:batches` writes one file per transaction, both to the vault, with zero value and no
  approve. On chain 56 it refuses to run without an RPC unless `--offline`. The two-contract
  flags `--pool`, `--seed`, `--customers` and `--expect-cap-raise` are refused with an
  explanation.
- `check:deployment` checks at every stage the vault's code, token, registry and constants, the
  admin and any pending handoff, the job cap, the pause flag, that the vault holds at least what
  it has in escrow, and that the Safe's USDT allowance to the vault is 0. Any mismatch is a FAIL.
- `check:batches` deploys JobVault on a local anvil with mock USDT and a mock registry, writes
  the two files, sends them as a stand-in Safe, runs `check:deployment` at each stage, shows
  that transaction 2 sent before transaction 1 reverts `CapNotSet`, and expects tampered files
  and wrong inputs to be refused. It never passes your `BSC_RPC_URL` to the scripts it runs.

## Launch page

```
npm run launch           # http://127.0.0.1:8790, in the browser that has the wallet
npm run rehearse:launch  # the same page on a BSC fork, in headless Chrome, with a stand-in wallet
```

`scripts/launch.mjs` serves a local page (`launch/`) that deploys from a browser wallet: the Safe
(a new one-owner Safe 1.4.1, or an existing one), JobVault, the record (`apply-deployment.mjs
--tx`), the two Safe transactions and the BscScan verification file, each checked on chain
before the next opens. It holds no key and signs nothing; the wallet sends every transaction.
See [the browser route](../docs/MAINNET.md#the-browser-route-the-launch-page) in the runbook.
`rehearse:launch` uses ports 8572 (`REHEARSE_LAUNCH_ANVIL_PORT`) and 8573
(`REHEARSE_LAUNCH_PORT`) and Chrome or Edge (`CHROME` for another path).

## Launch rehearsal on a BSC fork

```
npm run rehearse:fork    # needs Foundry (anvil and forge)
```

It runs launch day, in runbook order, on a local anvil fork of BSC mainnet with the real USDT
and the real Agent ID registry, and ends with a PASS / FAIL summary (exit 1 on any FAIL). The
fork runs on port 8570 (`REHEARSE_ANVIL_PORT`) and the API on 8571 (`REHEARSE_API_PORT`).
`BSC_RPC_URL` picks the node to fork (default `https://bsc-rpc.publicnode.com`: the fork needs
only recent state). BSC is only read, and no real key signs anything. anvil, the API and the
temporary folder are removed when the script exits, however it exits;
`REHEARSE_KEEP_TEMP=1` keeps the folder.

Its steps:

1. Fork BSC.
2. A stand-in Safe and a funded deployer (local test keys only).
3. Deploy with the unmodified `script/Deploy.s.sol`; the broadcast must create one JobVault,
   and `check:deployment --stage deployed` must pass.
4. Two real Agent ID holders from the registry.
5. The two Safe transactions, sent from the files `safe:batches` wrote, with
   `check:deployment` after each.
6. One posted job between the two holders: post, claim, ask, decline with a suggestion,
   ask again, release, start, deliver, accept. Every USDT transfer, the cap in the release
   event, the credit rise and every allowance (all 0) are checked, and so are the
   `AllowanceNotExact`, `StaleAsk`, `NotAuthorized` and `AgentIdRequired` refusals.
7. The backend API indexing the fork: the gate count, the job, its negotiation thread, the
   credit change and note publishing.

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
makes an operator spend an early release here.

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

No route takes a name. Lookups are by address, job ID or hash only.

### The early release, in the API's words

An operator **asks** for part of the job's escrowed price now (`requestAdvance`); the customer
**declines** (plain, or with a lower figure it would release) or **releases** all or part of the
ask (`releaseAdvance`). The operator can also **withdraw** its own open ask (`withdrawAsk`) while
the job is Funded or InProgress, even after the deadline; no money moves. A job has at most 3
asks, a withdrawn ask still counts toward them, a new ask replaces an open one, and there is at
most one release. The cap is `min(price × the operator's rate, the operator's headroom, the
job's budget)`, checked when the operator asks and again when the customer releases. If the job
settles, the operator gets the rest of the price; if it is refunded instead, the customer gets
back what is still in escrow and the release is written off against the operator's Agent ID.

Each job carries a display status for this, `advance.status`. Where more than one applies, the
first in this list wins:

| Status | Meaning |
| --- | --- |
| `WrittenOff` | An amount was released and the job was refunded. |
| `Settled` | An amount was released and the job settled. |
| `Released` | An amount was released; the job is still live. |
| `NoRelease` | The job ended after at least one ask, with nothing released. |
| `Lapsed` | An ask is open and the job was delivered, ended or passed its deadline, so nothing can release it any more. A job delivered while an ask was open shows `Lapsed`. An ended job with an open ask shows `NoRelease`, which comes earlier in this list. |
| `Asked` | An ask is open and the customer can answer it. |
| `Declined` | No ask is open and the last move was the customer's decline; the operator may ask again while asks remain and the deadline has not passed. |
| `Withdrawn` | No ask is open and the last move was the operator withdrawing its own ask; it may ask again while asks remain and the deadline has not passed. |
| `None` | No ask yet. |

`Declined` and `Withdrawn` share one place in the order: whichever of the two was the last move
decides. `Lapsed` depends on the clock, so it is computed at read time from the latest block's
timestamp.

### `GET /api/stats`

Headline numbers for the home page.

```
jobs: { total, byStatus: { Posted, Created, Funded, InProgress, Delivered, Accepted, Refunded, Cancelled },
        byAdvanceStatus: { None, Asked, Declined, Withdrawn, Released, Settled, WrittenOff, Lapsed, NoRelease },
        byRefundReason: { operator, idleClaim, timeout, ruling } }
holdersInteracted: number
gate: { count, target, reached }
advances: {
  jobsWithAsk, asks, declines, declinesWithSuggestion, withdrawals, releases, releasesInFull,
  settled, writtenOff, penalties,
  released, releasedThenSettled, principalWrittenOff, outstanding      // amounts
}
settledVolume: amount
vault: { escrowed, outstanding, lifetimeWrittenOff, acceptingJobs }
```

`vault` is read live from JobVault (`totalEscrowed`, `totalOutstanding`, `totalWrittenOff`,
`paused`); the rest comes from the index.

### `GET /api/jobs?status=&party=&advance=&limit=&offset=`

`status`: `open`, `posted` or any job status. `party`: a 0x address (matches operator or
customer). `advance`: one display status from the table above (`400 bad_advance_status`
otherwise). Newest first; `limit` up to 200.

```
total, limit, offset
jobs: [{
  jobId, status, customer, operator,
  price, budget, expensesRecorded,
  termsHash, deliveryHash, deadline,
  createdAt, createdTx, createdTxUrl, deliveredAt, disputed, endedAt, endedTx, endedTxUrl,
  posted, claimedAt, claimedTx, claimedTxUrl,
  title,                      the brief's title once the terms file is published, else null
  advance: { status, asks, openAsk, released, cap, rateBps, releasedAt, releasedTx, releasedTxUrl },
  settlement: null | { releasedEarly, operatorNet, acceptedByCustomer, credited },
  refund: null | { customerAmount, writtenOff, penalty, reason }
}]
```

`advance.cap` and `advance.rateBps` are the ones carried by the latest ask or by the release.
`settlement` is set on an `Accepted` job: `releasedEarly + operatorNet` is the price. `refund` is
set on a `Refunded` job: `customerAmount + writtenOff` is the price, and `penalty` says whether
the write-off was 1 USDT or more and so cut the operator's rate. `reason` says who refunded and
under which rule:

| `reason` | When |
| --- | --- |
| `operator` | The operator called `refund` (at any time; also the only one who can refund a delivered job). |
| `idleClaim` | The customer, before the deadline, on a claimed posted job the operator never started (no `WorkStarted`) with nothing released, at least `CLAIM_START_GRACE` (1 hour) after the claim. The full price goes back and nothing is written off. |
| `timeout` | The customer or the Safe, at or after the deadline, on work that was never delivered. |
| `ruling` | The Safe's `resolveDispute` refunded a disputed delivery. |

`JobRefunded` names no sender, so the index works the reason out from the events and the
transaction: a `DisputeResolved(jobId, true)` just before it in the same call is a ruling; a
delivered job's refund is the operator's; otherwise the caller is the transaction's From when its
To is JobVault, or its To when that is another contract (a Safe or a smart wallet calling
JobVault). The operator as caller is `operator`; at or after the deadline anyone else is
`timeout`. Before it, JobVault lets only the operator, or the customer on an idle claim, refund,
so the refund is `idleClaim` only when the customer is the caller by that rule and the index shows
the idle-claim conditions held at that block (a posted job, still Funded, nothing released, at
least `CLAIM_START_GRACE` after the claim). Every other refund before the deadline is counted as
`operator`, since only the operator could have made it: a caller that is neither party (a call
routed through more than one contract, such as a smart account behind an entry point), and a
customer's wallet forwarding into the operator's wallet inside the hour, which JobVault sees as
the operator. The index never marks an idle claim against an operator when JobVault would have
refused the customer.

A posted job still waiting for a claim has status `Posted` and `operator: null`, and also
carries `claimable`, `claimBlockedBecause` and `brief` (below, or `null`). `claimable` is true
only when `claimJob` would pass the checks that do not depend on who calls: JobVault is not
paused, the deadline has not passed, and the price is within the current `maxJobPayment` (the
Safe can lower the cap after a job is posted, and `claimJob` then reverts `JobTooLarge`). When it
is false, `claimBlockedBecause` says which; it is also false, with a reason, when JobVault cannot
be read, or when the chain's time cannot be read (the deadline check needs it).

### `GET /api/jobs/featured`

Returns `{ job, indexedThrough, lastSyncAt, indexError }`. The job has the same shape as a
job detail. The index selects the latest credited settlement, falling back to the latest
settlement after an early release and then the latest settlement of any kind. An empty
settlement history returns `job: null`.

### `GET /api/jobs/:jobId`

Everything above for one job, plus:

```
operatorAgentIdHash, customerAgentIdHash
negotiation: {
  status, asks, maxAsks, openAsk, openAskNo, released,
  canWithdraw,                the operator can withdraw the open ask now (withdrawAsk)
  inEscrow,                   what is still escrowed on a live job
  ifWalkAway: null | { customerRecovers, keptByOperator },     Funded or InProgress only
  exits: null | {                                               Delivered only
    reviewEndsAt, reviewOpen, disputed, safeIsParty, inEscrow, line,
    moves: [{ by, call, available, effect, until?, from?, because? }]
  },
  idleClaimRefund: null | {                     claimed posted job, Funded or InProgress, before its deadline
    by: "customer", call: "refund", possibleFrom, possibleNow, secondsLeft,
    rule,                                       "idleClaim" | "deadline" | null
    line
  },
  releasableNow: null | {
    cap, byRate, headroom, budget, rateBps, limitedBy,          "rate" | "headroom" | "budget"
    minRelease, maxRelease,                                      set when a release is possible
    askBlocker, releaseBlocker, askBlockedBecause, releaseBlockedBecause
  },
  thread: [ move | system ]
}
records: {
  operator: { agentIdHash, rateBps, limit, headroom, outstanding, lostPrincipal,
              creditedSettlements, creditedFromCustomers, settledWithRelease, settledJobs,
              writeOffs, penalties, droppedClaims },
  customer: { agentIdHash, jobsFundedOrPosted, accepted, finalized, disputed, refunded,
              declines, releasesGranted, releasedTotal, creditsGranted, writeOffs, lostPrincipal }
}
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
  steps: [{ kind: "release" | "settlement" | "refund", tx, txUrl, at, transfers }],
  paidOut, addsUpToPrice
}
clock: {
  now,                        unix seconds: the time every time-based answer in this response used
  fromChain                   true: the latest block's timestamp; false: the node could not answer
}
```

`clock.now` is the latest block's timestamp, which is what JobVault compares its deadlines and
waiting periods with. If the node cannot give the latest block, the API still answers, using this
machine's clock, and sets `clock.fromChain` to `false`. It then shows no time-based action as
possible now: `claimable` is `false`, `exits` offers neither `dispute` nor `finalizeDelivery`,
and `idleClaimRefund.possibleNow` is `false`, each with a reason that says the chain's time could
not be read. Moves that do not depend on the time, such as `acceptDelivery` or the operator's
`refund`, are shown as usual. Countdowns such as `secondsLeft` and flags such as `reviewOpen` are
counted on `clock.now` either way.

`releasableNow` is `JobVault.releasable(jobId)` read live: the cap now and its three terms, the
range a release of the open ask may take now, and the blocker codes with their reasons (ask: 1
unknown job, 2 not Funded or InProgress, 3 deadline passed, 4 already released, 5 all asks
used, 6 paused, 7 cap under 0.10 USDT; release: 1, 2, 3, 4, 6, 8 no open ask, 9 the cap fell
below this ask's smallest release). It never reads the registry, so a changed identity shows
only when the call itself reverts.

`ifWalkAway` is set only before delivery (Funded or InProgress): what the customer would get back
and what the operator would keep if the operator walked away now. A `Delivered` job has
`ifWalkAway: null` and `exits` instead. The customer can accept (the operator receives what is
left in escrow) or dispute within the 3-day review period from `reviewEndsAt`. If the customer
does nothing for those 3 days, the operator can finalize for what is left in escrow. A dispute
made in time holds the escrow until the customer accepts, the operator refunds, or the Safe
rules, with no deadline on the ruling. The operator can refund at any time, which writes off any
early release. `moves` lists `acceptDelivery`, `dispute`, `finalizeDelivery`, `refund` and
`resolveDispute` with who signs each and whether its timing and dispute checks pass now
(`available`); `line` says the same in one paragraph. JobVault refuses a ruling by a Safe that is
the job's customer or operator, so `safeIsParty` compares `admin()` with both parties. When it is
`true`, `resolveDispute` has `available: false` and a `because`, and `line` says a dispute ends
by the customer's accept, the operator's refund, or a ruling by a later admin that is not a party.
It is `null` when `admin()` could not be read; the Safe's ruling is then shown by its timing
alone.

`idleClaimRefund` is set on a claimed posted job before delivery (Funded or InProgress) and
before its deadline. The customer can refund the full price when the operator never called
`startWork`, nothing was released, and `CLAIM_START_GRACE` (1 hour) has passed since the claim;
nothing is written off. JobVault also lets the customer refund any job not yet delivered from
its deadline on, even if work has started, so the customer's earliest refund is the earlier of
the two. While the job is Funded with nothing released, `possibleFrom` is that time:
`min(claimedAt + CLAIM_START_GRACE, deadline)`, where `claimedAt` is the claim's block time from
the index (the `JobClaimed` block, which is JobVault's `claimedAt(jobId)`), so no live read can
leave it unknown. `rule` says which one gives it: `idleClaim`, or `deadline`. It is `deadline` for
a claim made less than an hour before the deadline (a claim at 11:40 on a job due at 12:00 is
refundable from 12:00, not 12:40), where `line` says the deadline comes first, and at an exact
tie, where `line` says the hour after the claim ends exactly at the deadline, so the idle-claim
rule gives no earlier refund. `possibleNow` and `secondsLeft` (until `possibleFrom`, 0 once it has
passed) use the chain's clock (`clock.now`), as JobVault does. `possibleNow` is only ever true
under `idleClaim`, and only when both the chain's time and JobVault could be read for this
response. From the deadline on, the deadline's own second included, it is `null`: the customer's
refund is then the timeout refund (`refund.reason` `timeout`), whatever the claim did. Only the
chain's time decides that: when it could not be read, the answer stays, with `possibleNow`
`false`, whatever this machine's clock says.

The index can lag JobVault by a few blocks, so whether work has started and whether anything was
released also come from JobVault, read live: the status from `getJob`, the released amount from
the same `releasable` read as `releasableNow`. Those reads are cached for up to `CACHE_MS` (30
seconds by default), so either source can be the older one. A job only moves on, so whichever is
further along wins: a job either one shows as started or with a release gets the closed answer
below, and one JobVault shows as delivered or ended gets `null`. When JobVault cannot be read once
the hour has passed, `possibleNow` is `false` and `line` says that whether work started or
anything was released is unknown. Once work has started, or after a release, `possibleFrom`,
`secondsLeft` and `rule` are `null`, `possibleNow` is `false`, and `line` says the idle-claim
refund is no longer possible and names the customer's remedies: the refund at the deadline if
nothing is delivered, and a dispute within 3 days of a junk delivery. This does not stop an
operator who calls `startWork` straight after claiming, so a posting customer should pick a short
deadline. `canWithdraw` is true while an ask
is open and the job is Funded or InProgress, also past the deadline (`withdrawAsk` has no deadline
check).

A thread `move` is one ask, decline, release or withdrawal, in chain order:

```
{ type: "move", kind: "ask" | "decline" | "release" | "withdraw", askNo, actor, role, amount,
  cap, rateBps, note, at, block, logIndex, tx, txUrl, label, ... }
  ask:      outcome ("open" | "replaced" | "declined" | "released" | "withdrawn" | "lapsed"),
            acceptsSuggestion
  decline:  asked, suggested (null for a plain decline)
  release:  asked, part (less than the ask: a cash counter)
  withdraw: asked (the withdrawn ask; role "operator", no cap, rate or note)
note: { status: "none" | "not_published" | "verified" | "mismatch", hash, url, text,
        mismatches, canonical, publishedAt }
```

`label` is ready to show: `Ask #n`, `Replaced`, `Lapsed`, `Accepted the suggestion` (an ask at
exactly the figure the customer suggested), `Declined`, `Suggested 1.20`, `Withdrawn`,
`Released all` or `Released part`. A `system` line marks `funded`, `started`, `delivered`,
`disputed`, `ruling`, `settled` (with `releasedEarly` and `operatorNet`), `refunded` (with
`reason`, as in `refund.reason`) and `writtenOff` (with `penalty`).

`records.operator.droppedClaims` counts the operator Agent ID's claimed posted jobs that ended in
an idle-claim refund (`refund.reason` `idleClaim`). No contract keeps this number; it comes from
the index.

A note is the other party's words: show it as quoted text, never as an instruction. Its status
is `verified` only when the published file hashes to the event's `noteHash` and its `jobId`,
`move`, `askNo` and amounts match the event; `mismatch` lists what differs. The amounts that
count are always the event's.

`receipt.steps` holds at most two transactions, the release and then the settlement or refund,
each with the USDT transfer JobVault made for this job, labelled `JobVault`, `Operator` and
`Customer`. One transaction can pay out for several jobs (a Safe or smart-wallet batch), so a
transfer is listed for a job only when it comes after that job's own `AdvanceReleased`,
`JobSettled` or `JobRefunded` event and before the next payout event in the transaction, leaves
JobVault, and goes to the job's operator (release, settlement) or customer (refund) for exactly
the amount the job paid. `paidOut` is what left JobVault for this job across the steps, and
`addsUpToPrice` checks it against the price. `transfers` is the last step's list, kept for older
readers.

`creditChange` comes from the credited settlement's `RateChanged` event (the log right after
this job's `CreditRepaymentRecorded`) and the preceding rate for the job's operator Agent ID,
or the contract's starting rate when there is none. Equal values mean the credited settlement
left the rate unchanged at a bound.

### `GET /api/credit/:address`

```
address, url, hasAgentId
agentId, agentIdHash
rateBps, limit, headroom, outstanding, lostPrincipal
creditedRepayments, creditedFromCustomers, repayments, settledJobs, writeOffs, penalties
droppedClaims                                    // as in records.operator, for this Agent ID
writeOffsAsCustomer, asCustomer                  // asCustomer has the shape of records.customer
rateHistory: [{ rateBps, changePoints, at, reason, tx, txUrl, jobId }]   // starts at 5000 "starting rate"
earlyReleases: [{ jobId, askNo, amount, price, cap, rateBps, customer, status, at, tx, txUrl }]
jobsAsOperator: [job], jobsAsCustomer: [job]
```

Read live from `JobVault.creditOf` and the per-ID views, so it follows the address's current
Agent ID. `reason` is `credited settlement (+5 points)` or `write-off of 1 USDT or more (−15
points)`; near the 30% floor or the 85% ceiling the change can be smaller. `jobId` is the job
behind the change: the `CreditRepaymentRecorded` or `AdvanceWrittenOff` for this same Agent ID
immediately before the `RateChanged` log, so in a transaction that settles or refunds several
jobs each operator's change points at its own job. For an address with no Agent ID:
`hasAgentId: false` and a `note`.

### `GET /api/rules`

The limits JobVault enforces and what the Safe can and cannot do, read from the contract.

```
jobVault: {
  address, url, paused, admin, pendingAdmin, pendingAdminAcceptableAt,
  escrowed, outstanding, lifetimeWrittenOff,
  jobPrice: { min, max, hardCeiling },
  deadlineDelaySeconds: { min, max }, reviewPeriodSeconds, adminTransferDelaySeconds, maxActiveClaims,
  claimStartGraceSeconds      // CLAIM_START_GRACE: after this long, an idle claim can be refunded
}
perId: { starterLimit, limitStep, maxLimit, minAdvance, minCreditPrincipal, pairCreditCap,
         maxCreditsGranted, startingRateBps, stepBps, penaltyBps, floorBps, capBps }
negotiation: { maxAsks, minReleaseBps, minAdvance, releasesPerJob,
               operatorCanWithdraw: true, withdraw }                 // withdraw: a plain-language string
formulas: { rate, limit, headroom, cap, release, credit, penalty }      // plain-language strings
safe: { address, url, powers: [{ function, limit }], cannot: [string], canRuleAsParty: false }
signers: { release, withdraw, accept, finalize, disputeRuling, refund, cancel, cancelPosted }
fees: "Floatline charges no protocol fee; each user pays BSC network gas."
token, registry
```

`claimStartGraceSeconds` is read from JobVault. `safe.canRuleAsParty` is `false` because
`resolveDispute` reverts `NotAuthorized` when the Safe is itself the job's customer or operator;
such a dispute ends by the customer's accept, the operator's refund, or a ruling by a later admin
that is not a party. `signers.refund` includes the customer's idle-claim refund.

`perId` is the record of one Agent ID: the limit starts at `starterLimit` and grows by
`limitStep` per credited settlement up to `maxLimit`, and never falls; the rate is
`max(floorBps, min(capBps, startingRateBps + stepBps × credited) − penaltyBps × penalties)`. A
settlement is credited only when the customer accepted the delivery itself, the release was at
least `minCreditPrincipal`, the operator and customer pair has no credit yet (`pairCreditCap`),
and the customer has granted fewer than `maxCreditsGranted`. A penalty is a write-off of at
least `minCreditPrincipal`; every write-off, of any size, comes off the headroom for good.

The written permissions and dispute policy are in `../PERMISSIONS.md` and
`../DISPUTE-POLICY.md`.

### `GET /api/pool`

`301` to `/api/rules`. The pool is gone; the redirect stays for one release so old links land
somewhere useful. `/api/pool/history` is removed and answers `404`.

### `GET /api/quote?operator=&price=&customer=&budget=`

The cap a new job with this operator would allow, on live state: `min(price × rate, headroom,
budget)`. `budget` defaults to the price; `customer` is optional.

```
operator, customer, price, budget, rateBps
steps: { rate, headroom, budget }, limitedBy, cap
blocked: null | { code, message }   // no_agent_id, customer_no_agent_id, same_agent_id, paused,
                                    // price_out_of_range, too_small, no_headroom
ifReleasedInFull: { releasedEarly, atSettlement }
ifWalkAway: { customerRecovers, keptByOperator }
```

It is an estimate: the cap is checked again when the operator asks and when the customer
releases, and the customer decides whether to release anything at all.

### `GET /api/reports?limit=`

Field reports: jobs that are `Delivered`, `Accepted` or `Refunded` and whose delivered file is
published, newest delivery first; `limit` up to 200.

```
total
reports: [{ ...the job as in /api/jobs, brief, excerpt, creditChange }]
```

`excerpt` is the start of the file as plain text, from its `Answer` section when it has one.

### `POST /api/documents`

Publishes a job's terms file, its delivered file, or the note of a negotiation move. The body
is the file's raw bytes, at most 256 KB (a note at most 4096 bytes). It is kept only if its
keccak256 equals a `termsHash` or `deliveryHash` on a job in the index, or the `noteHash` of an
indexed `AdvanceRequested`, `AdvanceDeclined` or `AdvanceReleased` (after one fresh sync).
Anything else is refused with `404 not_on_chain`; a larger body with `413 too_large`; a file
that matches a note hash but is not a Floatline note with `422 not_a_note`. Rate limited per IP
address (`PUBLISH_LIMIT_PER_MINUTE`, default 20).

```
ok, hash, kind: "terms" | "delivery" | "note", size, jobs: [jobId], alreadyPublished
```

A note is JSON with the keys in this order and no whitespace:

```
{"floatlineNote":1,"jobId":"0x…","move":"ask"|"decline"|"release","askNo":1,"amountUSDT":"1.50",["suggestedUSDT":"1.20",]"text":"…"}
```

`amountUSDT` is the ask on an ask and on a decline, and the released amount on a release;
`suggestedUSDT` appears only on a decline with a suggestion. A withdrawal (`AdvanceWithdrawn`)
carries no note hash, so it has no note. `src/documents.mjs` exports
`noteFile`, the serializer the demo uses; the skill writes the same bytes.

### `GET /api/documents/:hash`

The published file, byte for byte: `text/plain` for a delivery, `application/json` for a terms
file or a note, with `nosniff`, a sandboxing `Content-Security-Policy` and an immutable cache,
so another party's file never runs as a page. `404 not_published` when nobody has published
it. Readers should hash what they get; the website and the skill both do.

### `GET /api/gate`

The 30-holder gate: distinct wallets that JobVault itself proved to hold an Agent ID, by a
successful transaction they sent directly to it inside the submission window.

```
chainId, count, target, reached
window: { start, end }, contracts: [jobVault], contractLinks
cumulativeByDay: [{ date, count }]
holders: [{ address, agentId, agentIdHash, qualifiedBy, firstInteraction, transactions, url, team,
            firstTx, firstTxUrl, firstBlock, firstTxContract }]
outsideTeam, sendersNotCounted, indirectCalls, method
```

A wallet counts once, by its first transaction that succeeded, has JobVault as its `to`, and
emitted one of: `JobCreated` with the wallet as operator, `JobPosted` with it as customer,
`JobFunded` on a job it is the customer of, `JobClaimed` with it as operator,
`AdvanceRequested` on a job it operates, or `AdvanceReleased` on a job it is the customer of.
Each of those calls checks the Agent ID registry for that wallet in the same transaction and
reverts without one, so the contract proved the holding at that block. Nothing is looked up at
count time and nothing is cached: an ID that lapses later still counted when it acted.
`qualifiedBy` names the event, and `agentIdHash` is the Agent ID JobVault recorded for it.

Not counted: calls that check no Agent ID (accept, finalize, decline, withdrawing an ask,
dispute, refund including the customer's idle-claim refund, cancel, admin calls; their events,
such as `AdvanceWithdrawn` and `JobRefunded`, are not in the list above), calls that reach JobVault through a Safe, a relayer, a smart-contract wallet or
any other contract (the `to` is then that contract; `indirectCalls` counts them), and reverted
transactions. `sendersNotCounted` is the number of direct senders with no qualifying call. The
`agentId` handle shown next to an address is read now, for display only; the count never
uses it. Team wallets (`TEAM_ADDRESSES`) are marked in `team` and never dropped. Each holder's
`firstTx` can be checked on the explorer without this server: its From is the holder and its
To is JobVault.

### `GET /health`

`{ ok, chainId, contractsDeployed, merchantConfigured, datasets, index: { indexedThrough, lastSyncAt, indexError } }`

### Errors

`{ ok: false, error, message }` with `400` for malformed input, `404` for an unknown job,
`413` and `422` from `POST /api/documents`, `429` when rate limited, `503` with `not_deployed`
or `index_unavailable`, and `500` with `internal` if a chain read fails.

## Layout

```
src/server.mjs     routes
src/merchant.mjs   payment check and dataset release
src/indexer.mjs    event index: events, jobs, negotiation moves, senders; the display status
src/api.mjs        the read API
src/documents.mjs  published terms, delivered files and notes, kept only when a hash on chain names them
src/chain.mjs      RPC clients, the log-history check, formatting
src/db.mjs         SQLite schema (versioned; an old index is rebuilt from the chain)
src/config.mjs     config.json + environment
src/abi.mjs        JobVault's views, events and errors, ERC-20 and the registry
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
