# Customer-released advances (one contract)

Status: spec for build, 30 Nov 2026. Deploy on BSC mainnet by 3 Dec 2026 at the latest.
Nothing in the repo has changed yet. This file is the frozen design that the contract, tests,
backend, skill, website and docs tracks build from.

---

## 1. Summary and why

**The change.** The team-funded FloatPool goes away. An advance becomes part of the customer's
own escrowed price, paid to the operator early. The operator asks for an amount on chain and
can attach a published reason. The customer answers on chain in one of three ways:

- **Release** the full ask, or part of it (a counter paid in cash). Money moves in this, the
  customer's own transaction.
- **Decline**, optionally suggesting a lower figure the customer would release. No money
  moves. The operator may ask again.
- Say nothing. The ask lapses at delivery or at the deadline.

The rest of the price is paid at settlement. If the operator walks away after a release, the
customer gets back what is left in escrow. A write-off of the released amount is then recorded
against the operator's Agent ID and on the customer's own record. The contract cannot take
money back from a wallet.

**The Agent ID record is enforced, not just shown.** JobVault refuses any ask or release
above the cap the operator's Agent ID record allows. The cap is the smallest of three amounts: price × the record's rate,
the Agent ID's remaining limit, and the job's budget. It is checked when the operator asks and
again when the money moves. Settlements and write-offs update the record per Agent ID, with the
same formulas FloatPool uses today.

**Why this design.** Three designs were judged. Average scores:

| Design | Security | Judging | Feasibility | Average |
|---|---|---|---|---|
| Minimal (customer release, one JobVault) | 8.0 | 7.6 | 8.5 | 8.0 |
| UX (ask and answer with money) | 7.5 | 8.3 | 7.0 | 7.6 |
| Single (symmetric offers) | 6.0 | 6.1 | 5.5 | 5.9 |

The minimal design wins, and feasibility backs it. It is the only one with working code: a
patched JobVault on a scratch copy builds at 18,626 B runtime and passes 3 smoke tests. The
single design is out because a customer's offer could be accepted in the operator's
transaction, so the payee's transaction moved the payer's money.

This spec is the minimal design plus these fixes and grafts:

| Change | From | Fixes |
|---|---|---|
| A release may be any amount from max(0.10, 25% of the ask) up to the ask. A partial release is a counter paid in cash. | UX, feasibility | A lower deal took 4 transactions; the customer can now settle it in 1. |
| `releaseAdvance` and `declineAdvance` name the ask number (`StaleAsk`). | UX | The operator could re-ask the same amount with a different reason. |
| Counter and reject merge into `declineAdvance(askNo, suggested, note)`. | judging, security | Fewer transactions that only talk; the turn order stays strict. |
| A customer ID grants at most 3 credits in its lifetime (`creditsGranted`). | security | A reusable ring of sock-puppet customers could farm credit for many operators. |
| A write-off cuts the rate only when R ≥ 1 USDT. R always counts against the limit. | security, UX | A customer could release 0.10 and then refund on timeout to cost the operator 15 rate points. |
| `releasable(jobId)`: a view that never reverts and returns the cap breakdown. | UX, feasibility | `quoteAdvance` reverted for about 8 reasons. |
| The cap and rate go in both the ask event and the release event. | single | Anyone can see on BscScan that the record bounded the money. |
| Per-job storage is `{openAsk, released, asks}`. The display status is derived off chain. | judging | The 7-value status enum duplicated the job status. |
| `CustomerSideWriteOffRecorded`, `CreditRepaymentRecorded` and `RateChanged` keep their signatures and adjacency. | minimal | The API's log_index+1 lookup and its stats queries keep working. |
| One release per job. | security, feasibility | Keeps a single R in every accounting path. Milestone releases are open question Q2. |

**What it removes.** Team money at risk, the seed, the fee, the reserve, deposits and shares,
the advance-eligible customer list, pool caps and their timelock, and the wiring step. Wiring
the wrong address was a known launch blocker because it cannot be undone.

---

## 2. Hackathon rules: how the design meets each one

| Rule | How it is met |
|---|---|
| Exact token approvals only | The only approval anywhere is the customer's approval of exactly the price, before `fund` or `postJob`. The negotiation needs no approval. JobVault approves nothing (the `forceApprove` to the pool is deleted). |
| The user confirms every transaction | Every move is one transaction from the holder's own wallet to JobVault. The skill builds calldata, shows a preview and executes only on an explicit yes. Nothing is batched and nothing is released automatically. Escrow leaves early only in `releaseAdvance`, sent by the payer. |
| No server-held sessions, no QR or pairing login | The backend has no login. Note files are accepted only when an on-chain event carries their hash. |
| No name-to-wallet lookup | Addresses come from the user or from a job read from the chain. Showing the handle of an address the chain returned (registry `handleOf`) is wallet-to-name, which is allowed, as today. |
| No paid clicks or volume manipulation | No move is rewarded. Credit comes only from an explicitly accepted settlement with a release of at least 1 USDT, once per operator-customer pair, and at most 3 times per customer ID. The gate counts distinct holders. |
| Holder gate: outer tx sender is the holder, tx.to is a Floatline contract | There is one contract, JobVault, and every holder action calls it directly. |
| Never claim Agent ID is collateral, that repayment is guaranteed, "first", or any return or yield | Section 14 has the required honesty text. Docs and the site must contain none of these claims. |

---

## 3. Contracts after the change

**Deployed contracts:** one, `JobVault` (`contracts/src/JobVault.sol`). It keeps its name and
file, so the config key `jobVault`, the backend labels, the tests' `vault` and the `getJob`
tuple stay as they are.

- `JobVault is AgentIdGate, ReentrancyGuard`. The constructor is unchanged:
  `(asset, registry, admin)`. It checks 18 decimals and that the registry has code, and the
  contract starts paused.
- `contracts/src/AgentIdGate.sol`: no code change. The NatSpec list of registry read points
  becomes: `createJob`, `fund`, `postJob`, `claimJob`, `requestAdvance`, `releaseAdvance`.
- `contracts/src/interfaces.sol`: keeps `IAgentIdRegistry` and `IERC20Decimals`. Deletes
  `IFloatPool` and `IJobVaultView`.
- `contracts/src/interfaces/IFloatlineCredit.sol`: the ABI is unchanged. JobVault now has all
  12 functions with the same selectors and the same `Credit` struct. Only the NatSpec changes:
  "FloatPool" becomes "JobVault", and "team-funded pool" becomes "early releases customers
  chose to make". `writtenOffJobs` is redefined as "write-offs of at least 1 USDT".
- `contracts/examples/CreditGatedList.sol`: comment only. It points at JobVault.

**Deleted:**

- `contracts/src/FloatPool.sol`: the whole file (571 lines). That covers deposit and withdraw,
  shares, the depositor allowlist, `setCaps`, `executeCapsRaise`, `cancelCapsRaise` and the
  2-day raise timelock, the 2% fee, the reserve, the exposure, utilisation and hard caps,
  `grantAdvanceEligibleCustomer` and `revokeAdvanceEligibleCustomer`, `wireJobVault`,
  `requestAdvance(bytes32)`, the old `quoteAdvance`, `repayAdvance`, `writeOff`,
  `openAdvanceOf`, and the pool's own pause and admin.
- In JobVault: `floatPool`, `wireFloatPool`, the `Wired` event, the errors `AlreadyWired`,
  `NotWired` and `ConfigurationMismatch`, the 5 `NotWired` checks, and the `forceApprove`.
- `contracts/test/mocks/FloatPoolHarness.sol` becomes `JobVaultHarness.sol` (`contract
  JobVaultHarness is JobVault`), with the same `setHistory`.

**Moved from FloatPool into JobVault unchanged:** the `Credit` struct (same field order),
`advanceRate` (use `SafeCast.toUint16`, as FloatPool does), `idLimit`, `idHeadroom`,
`creditOf`, the 8 credit mappings, and the constants `BASE_BPS`, `GROWTH_BPS`, `PENALTY_BPS`,
`FLOOR_BPS`, `CAP_BPS`, `STARTER_LIMIT`, `LIMIT_STEP`, `MAX_ID_LIMIT`, `MIN_ADVANCE`,
`MIN_CREDIT_PRINCIPAL` and `PAIR_CREDIT_CAP`.

**Start from the prototype** in `docs/design/prototype/` (`JobVault.sol` and `Proto.t.sol`).
Its `_settle`, `_refund`, `_advanceCap` and credit views
carry over. Its `counterAdvance`, `rejectAdvance`, `releaseAdvance`, `quoteAdvance`, the
`AdvanceStatus` enum and the `Advance` struct are replaced by section 5.

**Size budget.** The prototype is 18,626 B, against the EIP-170 limit of 24,576 B. The
additions (`releasable`, `creditsGranted`, the askNo checks) are estimated at under 1.5 KB.
Run `forge build --sizes` after each addition. If it gets tight, in order: drop
`totalWrittenOff`, drop `jobEconomics` and `jobDeadline` (only the pool used them), then lower
`optimizer_runs`.

---

## 4. Storage layout

The contract is not upgradeable, so the order below is the declaration order, for
readability only.

```solidity
// inherited: ReentrancyGuard._status; AgentIdGate.registry (immutable)
IERC20  public immutable asset;
address public admin;
address public pendingAdmin;
uint64  public adminTransferAcceptableAt;
bool    public paused;
uint256 public maxJobPayment;
uint256 public totalEscrowed;      // = sum over live jobs of (price - released)
uint256 public totalOutstanding;   // = sum of released on live jobs
uint256 public totalWrittenOff;    // lifetime released amounts written off

mapping(bytes32 => Job)    public jobs;              // Job struct unchanged
mapping(bytes32 => uint64) public deliveredAt;
mapping(bytes32 => bool)   public disputed;
mapping(bytes32 => uint64) public terminalAt;
mapping(bytes32 => bool)   public usedReceiptHashes;
mapping(uint256 => uint256) public settledJobs;
mapping(bytes32 => bool)   public posted;
mapping(uint256 => uint256) public activeClaims;

// Early release, one per job
struct Advance {
    uint128 openAsk;   // amount of the open ask; 0 = no ask open
    uint128 released;  // amount released early; 0 = none; written once
    uint8   asks;      // asks made on this job, <= MAX_ASKS
}
mapping(bytes32 => Advance) public advances;   // getter: (openAsk, released, asks)

// Credit, keyed by Agent ID (moved from FloatPool, same names and types)
mapping(uint256 => uint32)  public acceptedJobs;     // credited settlements
mapping(uint256 => uint32)  public repaidJobs;       // settlements of jobs with a release
mapping(uint256 => uint32)  public writtenOffJobs;   // write-offs with R >= 1 USDT (rate input)
mapping(uint256 => uint256) public writtenOffPrincipal;   // all written-off R, any size
mapping(uint256 => uint256) public idOutstanding;
mapping(uint256 => mapping(uint256 => uint32)) public pairCredited; // operatorId => customerId
mapping(uint256 => uint32)  public customerSideWriteOffJobs;       // any size
mapping(uint256 => uint256) public customerSideWriteOffPrincipal;
mapping(uint256 => uint32)  public creditsGranted;   // NEW: credits this ID gave as a customer
```

`Advance` packs into 2 slots. The casts use `SafeCast.toUint128`. Amounts are bounded by the
cap, which is at most 20e18, so they never overflow.

**Constants.** Kept in JobVault: `MIN_JOB_PAYMENT 2e18`, `MAX_JOB_PAYMENT 20e18`,
`MIN_DEADLINE_DELAY 1 hours`, `MAX_DEADLINE_DELAY 7 days`, `REVIEW_PERIOD 3 days`,
`ADMIN_TRANSFER_DELAY 2 days`, `MAX_ACTIVE_CLAIMS 1`.

Moved from FloatPool: `BASE_BPS 5000`, `GROWTH_BPS 500`, `PENALTY_BPS 1500`,
`FLOOR_BPS 3000`, `CAP_BPS 8500`, `STARTER_LIMIT 1.8e18`, `LIMIT_STEP 0.5e18`,
`MAX_ID_LIMIT 10e18`, `MIN_ADVANCE 0.1e18`, `MIN_CREDIT_PRINCIPAL 1e18`,
`PAIR_CREDIT_CAP 1`.

New:

- `uint8 MAX_ASKS = 3`
- `uint16 MIN_RELEASE_BPS = 2500`: a partial release is at least 25% of the ask.
- `uint32 MAX_CREDITS_GRANTED = 3`: credits one customer ID can grant over its lifetime.

Deleted: `FEE_BPS`, `RESERVE_CUT_BPS`, `ID_EXPOSURE_CAP_BPS`, `UTILIZATION_CAP_BPS`,
`HARD_MAX_TOTAL_EXPOSURE`, `HARD_MAX_ADVANCE`, `CAP_RAISE_DELAY`.

---

## 5. Functions

Notation: `j = jobs[jobId]`, `a = advances[jobId]`, `op = j.operatorId`,
`cust = j.customerId`, `P = j.customerPayment`, `R = a.released`. "Live for asking" means
`j.status` is Funded or InProgress.

### 5.1 New: the negotiation

#### `requestAdvance(bytes32 jobId, uint256 amount, bytes32 noteHash) external returns (uint8 askNo)`

**Caller:** the job's operator. `noteHash` is the keccak256 of a published note file, or 0 for
no note.

**Checks, in this order:**

1. `paused` → `EnforcedPause()`
2. `callerId = _requireAgentId(msg.sender)` → `AgentIdRequired(msg.sender)` or
   `RegistryUnavailable()`
3. `j.customer == 0` → `UnknownJob()`
4. `msg.sender != j.operator` → `NotAuthorized()`
5. `callerId != op` → `IdentityMismatch(msg.sender)`
6. `_requireAgentId(j.customer) != cust` → `IdentityMismatch(j.customer)`
7. status is not Funded or InProgress → `InvalidStatus()`
8. `block.timestamp >= j.deadline` → `JobDeadlinePassed()`
9. `a.released != 0` → `DuplicateAdvance()`
10. `a.asks >= MAX_ASKS` → `AskLimit()`
11. `amount < MIN_ADVANCE` → `AdvanceTooSmall()`
12. `(cap, rate) = _advanceCap(j)`; `amount > cap` → `OverAdvanceCap(cap)`

**Effects:** `askNo = a.asks + 1`; `a.asks = askNo`; `a.openAsk = amount`. Any open ask is
replaced and can no longer be answered. No tokens move.

**Event:** `AdvanceRequested(jobId, op, askNo, amount, cap, rate, noteHash)`

#### `declineAdvance(bytes32 jobId, uint8 askNo, uint256 suggested, bytes32 noteHash) external`

**Caller:** the job's customer. `suggested == 0` is a plain decline. `suggested > 0` is a
non-binding counter: "I would release this much". It moves no money and commits no one.

**Checks, in this order:**

1. `j.customer == 0` → `UnknownJob()`
2. `msg.sender != j.customer` → `NotAuthorized()`
3. status is not Funded or InProgress → `InvalidStatus()`
4. `a.openAsk == 0` → `NoOpenAsk()`
5. `askNo != a.asks` → `StaleAsk()`
6. if `suggested != 0`: `suggested < MIN_ADVANCE` → `AdvanceTooSmall()`, and
   `suggested >= a.openAsk` → `SuggestionNotLower()`

There is no pause check, no deadline check and no registry read, so a decline works paused,
after the deadline and with the registry down.

**Effects:** `asked = a.openAsk`; `a.openAsk = 0`.

**Event:** `AdvanceDeclined(jobId, cust, askNo, asked, suggested, noteHash)`

#### `releaseAdvance(bytes32 jobId, uint8 askNo, uint256 amount, bytes32 noteHash) external nonReentrant`

**Caller:** the job's customer. This is the only way escrow leaves before the job ends.
`amount == openAsk` means the ask is approved; a smaller amount is a counter paid in cash. Either
way it is the job's one release.

**Checks, in this order:**

1. `paused` → `EnforcedPause()`
2. `j.customer == 0` → `UnknownJob()`
3. `msg.sender != j.customer` → `NotAuthorized()`
4. status is not Funded or InProgress → `InvalidStatus()`
5. `block.timestamp >= j.deadline` → `JobDeadlinePassed()`
6. `a.openAsk == 0` → `NoOpenAsk()`. This also covers "already released", because a release
   clears `openAsk` and no ask can follow it.
7. `askNo != a.asks` → `StaleAsk()`
8. `amount > a.openAsk` → `AboveAsk()`
9. `minRelease = max(MIN_ADVANCE, ceil(a.openAsk * MIN_RELEASE_BPS / 10000))`;
   `amount < minRelease` → `ReleaseTooSmall(minRelease)`
10. `_checkLiveIdentity(j)` → `AgentIdRequired`, `RegistryUnavailable`,
    `IdentityMismatch(customer)`, then `IdentityMismatch(operator)`
11. `(cap, rate) = _advanceCap(j)`; `amount > cap` → `OverAdvanceCap(cap)`. The cap is
    recomputed now, because a release on another job or a write-off may have lowered it since
    the ask.

**Effects, all before the transfer:** `a.openAsk = 0`; `a.released = amount`;
`idOutstanding[op] += amount`; `totalOutstanding += amount`; `totalEscrowed -= amount`.

**Event:** `AdvanceReleased(jobId, op, cust, askNo, amount, cap, rate, noteHash)`

**Then:** `asset.safeTransfer(j.operator, amount)`. This is the vault's own balance: no
`transferFrom` and no allowance.

#### `releasable(bytes32 jobId) external view returns (AdvanceQuote memory q)`

**Caller:** anyone (the skill, the backend, the website). It never reverts and never reads the
registry.

```solidity
struct AdvanceQuote {
    uint256 cap;       // min(byRate, headroom, budget): the largest ask allowed right now
    uint256 byRate;    // floor(P * rateBps / 10000)
    uint256 headroom;  // idHeadroom(op)
    uint256 budget;    // j.maxOperatingBudget
    uint16  rateBps;   // advanceRate(op)
    uint8   asks;
    uint256 openAsk;
    uint256 released;
    uint8   blocker;   // 0 = an ask is possible now
}
```

`blocker` codes, checked in this order (the earliest that applies is returned). Superseded by A5:
the built view returns `askBlocker` and `releaseBlocker` plus `minRelease` and `maxRelease`.

| Code | Meaning |
|---|---|
| 1 | unknown job |
| 2 | not Funded or InProgress |
| 3 | deadline passed |
| 4 | already released |
| 5 | 3 asks used |
| 6 | paused |
| 7 | `cap < MIN_ADVANCE` |

For codes 1 and 2 only `asks`, `openAsk` and `released` are filled in. The binding term
(`limitedBy`) is worked out off chain as the term equal to `cap`; on a tie it is named in the
order budget, headroom, rate. Live identity is not checked here: an ask or release with a
changed identity still reverts.

### 5.2 Moved views (unchanged formulas)

- `advanceRate(uint256 agentId) public view returns (uint16)`
- `idLimit(uint256 agentId) public view returns (uint256)`
- `idHeadroom(uint256 agentId) public view returns (uint256)`
- `creditOf(address account) external view returns (Credit memory)`: all zeros when
  `agentIdOf` returns 0, including when the registry is down.
- `agentIdOf(address)`, inherited.
- Public getters for every mapping and constant above.

### 5.3 Changed internals

#### `_advanceCap(Job storage j) private view returns (uint256 cap, uint16 rate)`

This is the prototype's code: `rate = advanceRate(op)`; `cap = P * rate / 10000`;
`cap = min(cap, idHeadroom(op), j.maxOperatingBudget)`.

#### `_settle(bytes32 jobId, Job storage j, bool explicit) private`

Called by `acceptDelivery` (explicit = true), `finalizeDelivery` (false) and
`resolveDispute(id, false)` (false).

1. `R = a.released`; `net = P - R`. `net > 0` always, because R ≤ 85% of P.
2. `j.status = Accepted`; `terminalAt = now`; `totalEscrowed -= net`; `settledJobs[op] += 1`;
   if `posted[jobId]`, `activeClaims[op] -= 1`.
3. If `R > 0`:
   - `idOutstanding[op] -= R`; `totalOutstanding -= R`; `repaidJobs[op] += 1`.
   - `credited = explicit && R >= MIN_CREDIT_PRINCIPAL && pairCredited[op][cust] < PAIR_CREDIT_CAP && creditsGranted[cust] < MAX_CREDITS_GRANTED`.
   - If credited: `pairCredited[op][cust] += 1`; `acceptedJobs[op] += 1`;
     `creditsGranted[cust] += 1`.
   - Emit, back to back: `AdvanceSettled(jobId, op, R)`, then
     `CreditRepaymentRecorded(jobId, op, cust, credited)`, then, only if credited,
     `RateChanged(op, advanceRate(op))`. RateChanged must sit at log_index + 1 of
     CreditRepaymentRecorded, because `backend/src/api.mjs settlementCreditChange` relies on it.
4. Emit `JobSettled(jobId, R, net)`, then `SettlementRecorded(jobId, explicit)`.
5. `asset.safeTransfer(j.operator, net)`. This is the only transfer.

#### `_refund(bytes32 jobId, Job storage j) private`

Called by `refund` and `resolveDispute(id, true)`. It never reads the registry.

1. `R = a.released`; `back = P - R`, which is always > 0.
2. `j.status = Refunded`; `terminalAt = now`; `totalEscrowed -= back`; if posted,
   `activeClaims[op] -= 1`. Emit `JobRefunded(jobId, back)`.
3. If `R > 0`:
   - `rateCut = R >= MIN_CREDIT_PRINCIPAL`
   - `idOutstanding[op] -= R`; `totalOutstanding -= R`; `totalWrittenOff += R`
   - `writtenOffPrincipal[op] += R`; if `rateCut`, `writtenOffJobs[op] += 1`
   - `customerSideWriteOffJobs[cust] += 1`; `customerSideWriteOffPrincipal[cust] += R`
   - Emit `AdvanceWrittenOff(jobId, op, cust, R, rateCut)`, then
     `CustomerSideWriteOffRecorded(jobId, cust, R)`, then, only if `rateCut`,
     `RateChanged(op, advanceRate(op))`.
4. `asset.safeTransfer(j.customer, back)`.

### 5.4 Existing external functions

| Function | Caller | Change |
|---|---|---|
| `constructor(asset, registry, admin)` | deployer | None (comment: "nothing runs until the Safe caps and unpauses"). |
| `setPaused(bool)` | Safe | Unpausing needs only `maxJobPayment != 0` (`CapNotSet`). The `NotWired` check is removed. Pause now also blocks `requestAdvance` and `releaseAdvance`. |
| `setMaxJobPayment(uint256)` | Safe | None. Bounds are [2e18, 20e18]. |
| `transferAdmin` / `acceptAdmin` | Safe / pending admin | None. Two steps, 2-day delay. |
| `createJob`, `fund`, `postJob`, `claimJob`, `cancelPosted`, `cancel` | as today | None. |
| `startWork` | operator | Code unchanged. NatSpec: it no longer closes the asking window. |
| `recordExpense`, `submitDelivery`, `dispute` | operator / customer | None. Delivery ends the asking window: an open ask lapses. |
| `acceptDelivery`, `finalizeDelivery` | customer / operator | The `NotWired` check is removed. Then `_settle`. |
| `resolveDispute(id, bool)` | Safe | The `NotWired` check is removed. Then `_refund` or `_settle(false)`. |
| `refund(bytes32)` | the operator any time; the customer or the Safe only after the deadline and only if undelivered | The `NotWired` check is removed. Then `_refund`. |
| `deriveJobId`, `derivePostedJobId`, `getJob`, `jobStatus`, `jobEconomics`, `jobParties`, `jobDeadline` | anyone | None. The `Job` tuple is unchanged, so the skill's `JOB_TUPLE` and the backend's `getJob` ABI stay as they are. |

### 5.5 Events

**New:**

```solidity
event AdvanceRequested(bytes32 indexed jobId, uint256 indexed operatorId, uint8 askNo, uint256 amount, uint256 cap, uint16 rateBps, bytes32 noteHash);
event AdvanceDeclined(bytes32 indexed jobId, uint256 indexed customerId, uint8 askNo, uint256 asked, uint256 suggested, bytes32 noteHash);
event AdvanceReleased(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, uint8 askNo, uint256 amount, uint256 cap, uint16 rateBps, bytes32 noteHash);
event AdvanceSettled(bytes32 indexed jobId, uint256 indexed operatorId, uint256 amount);
event AdvanceWrittenOff(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, uint256 amount, bool rateCut);
```

If `AdvanceReleased` hits stack-too-deep, emit it from a small private helper that takes
`(jobId, Job storage, askNo, amount, noteHash)`. Do not drop fields.

**Moved from FloatPool, same signature:**

- `CreditRepaymentRecorded(bytes32 indexed jobId, uint256 indexed operatorId, uint256 indexed customerId, bool credited)`
- `CustomerSideWriteOffRecorded(bytes32 indexed jobId, uint256 indexed customerId, uint256 principal)`
- `RateChanged(uint256 indexed agentId, uint16 newRateBps)`

**Same topic, field renamed:** `JobSettled(bytes32 indexed jobId, uint256 releasedEarly, uint256 operatorNet)`.
It was `advanceRepaid`. `releasedEarly + operatorNet == price`.

**Same signature, new meaning:** `JobRefunded(bytes32 indexed jobId, uint256 customerAmount)`,
which is now `price - released`.

**Unchanged:** `JobCreated`, `JobPosted`, `JobClaimed`, `JobIdentityBound`, `JobFunded`,
`WorkStarted`, `ExpenseRecorded`, `DeliverySubmitted`, `SettlementRecorded`, `JobCancelled`,
`DeliveryDisputed`, `DisputeResolved`, `PauseSet`, `MaxJobPaymentSet`, `AdminTransferStarted`,
`AdminTransferCancelled`, `AdminTransferred`.

**Removed:** `JobVault.Wired` and every FloatPool event (`Deposited`, `Withdrawn`,
`AdvanceIssued`, `AdvanceRepaid`, the old `AdvanceWrittenOff`, `BondSlashed`, `ReserveDrawn`,
`LossSocialized`, `CapsSet`, `CapsRaiseQueued`, `CapsRaiseCancelled`, `DepositorAllowed`,
`AdvanceEligibleCustomerSet`, and the pool's pause and admin events).

### 5.6 Errors

**New:** `NoOpenAsk()`, `StaleAsk()`, `AboveAsk()`, `AskLimit()`, `DuplicateAdvance()`,
`AdvanceTooSmall()`, `ReleaseTooSmall(uint256 minimum)`, `SuggestionNotLower()`,
`OverAdvanceCap(uint256 cap)`.

**Removed:** `AlreadyWired`, `NotWired`, `ConfigurationMismatch`.

**Skill hints:** `NotTreasury` becomes `NotAuthorized`, and every pool error hint goes.

---

## 6. State machine

```
JOB (enum unchanged; Posted stays last)

  createJob ─▶ Created ──fund──────────▶ Funded ──startWork──▶ InProgress ──submitDelivery──▶ Delivered
                  │                        ▲  │                    │                           │
                  └─cancel─▶ Cancelled     │  └──────refund────────┴──────────refund───────────┤
  postJob ──▶ Posted ──claimJob────────────┘                                                    │
                  └─cancelPosted─▶ Cancelled             Refunded ◀─resolveDispute(true)────────┤
                                                         Accepted ◀─accept / finalize /         │
                                                                    resolveDispute(false)───────┘

ADVANCE (per job; fields openAsk, released, asks; the asking window is Funded or InProgress
         and now < deadline)

  Idle(asks=k, released=0)
     │ requestAdvance [operator, k<3, window open, not paused, amount ≤ cap]
     ▼
  Open(askNo=k+1, openAsk=x)
     ├── requestAdvance [operator, k+1<3]           ─▶ Open(askNo=k+2, x')   (replaces; old askNo is stale)
     ├── declineAdvance(askNo, s) [customer]        ─▶ Idle(asks=k+1)        (no money; s = optional suggestion)
     ├── releaseAdvance(askNo, r) [customer,         ─▶ Released(R=r)        (money: escrow → operator)
     │      max(0.10, 25%·x) ≤ r ≤ x, r ≤ cap now,
     │      window open, not paused]
     └── delivery, refund, or deadline passing      ─▶ Lapsed (storage left as is; nothing can answer it)

  Released(R) ── any settle path ─▶ Settled   (derived: job Accepted and R > 0)
  Released(R) ── any refund path ─▶ WrittenOff (derived: job Refunded and R > 0)
```

**Guards:**

- The turns are strict. Only the operator asks. Only the customer declines or releases, and
  only against the current `askNo`. Neither the Safe nor a stranger has any negotiation
  function.
- One release per job. After it, `requestAdvance` reverts `DuplicateAdvance` and
  `releaseAdvance` reverts `NoOpenAsk`.
- A decline works with the job Funded or InProgress even after the deadline, while paused, and
  with the registry down.

**Display status, derived by the API:**

| Status | Condition |
|---|---|
| `None` | asks = 0 |
| `Asked` | openAsk > 0, job live for asking, before the deadline |
| `Declined` | the last move was `AdvanceDeclined`, released = 0 |
| `Released` | released > 0, job live |
| `Settled` | released > 0, job Accepted |
| `WrittenOff` | released > 0, job Refunded |
| `Lapsed` | openAsk > 0, and the job left the asking window or passed its deadline |
| `NoRelease` | asks > 0, released = 0, job ended |

**Pause** blocks `createJob`, `fund`, `postJob`, `claimJob`, `requestAdvance` and
`releaseAdvance`. It never blocks `declineAdvance`, `startWork`, `recordExpense`,
`submitDelivery`, `acceptDelivery`, `finalizeDelivery`, `dispute`, `resolveDispute`, `refund`,
`cancel` or `cancelPosted`.

**Registry reads** happen only in `createJob`, `fund`, `postJob`, `claimJob`,
`requestAdvance` and `releaseAdvance` (and in the `agentIdOf` and `creditOf` views, which use
try/catch). Settlement, refund, dispute and decline never read the registry.

---

## 7. Credit formulas (exact)

Everything is keyed by Agent ID: `id = uint256(keccak256(bytes(handle)))`, which is also the
registry token ID. Amounts are 18-decimal USDT.

**Rate, limit, headroom:**

```
rate(id)     = max(3000, min(8500, 5000 + 500·acceptedJobs[id]) − 1500·penaltyJobs[id]) bps
               (saturating; A4. penaltyJobs counts write-offs of R >= 1 USDT, A3)
limit(id)    = min(1.8e18 + 0.5e18·acceptedJobs[id], 10e18)          // never falls
headroom(id) = max(0, limit(id) − idOutstanding[id] − writtenOffPrincipal[id])   // losses never refill
```

**Cap on one job:**

```
cap(job) = min( floor(P · rate(op) / 10000), headroom(op), job.maxOperatingBudget )
```

The cap uses the job's snapshotted `operatorId`. It is checked when the operator asks and again
when the customer releases.

**Amount rules:**

- Ask: `0.10 ≤ ask ≤ cap`.
- Decline suggestion: `0` or `0.10 ≤ s < ask`.
- Release: `max(0.10, ceil(ask · 25%)) ≤ r ≤ ask`, and `r ≤ cap` at that block.
- At most 3 asks and 1 release per job.

**Limit use.** A release R adds R to `idOutstanding[op]` until the job ends. Because the limit
never falls, `idOutstanding + writtenOffPrincipal ≤ limit` holds at all times.

**Credit,** only in `_settle` with R > 0:

- `repaidJobs[op] += 1`, always.
- The settlement is credited if and only if all four hold:
  1. it settled by the customer's own `acceptDelivery` (not `finalizeDelivery`, not a Safe
     ruling);
  2. R ≥ 1.00 USDT;
  3. `pairCredited[op][cust] < 1` (once per operator-customer pair, ever);
  4. `creditsGranted[cust] < 3` (at most 3 credits per customer ID, ever).
- When credited: `acceptedJobs[op] += 1` (+5 rate points, +0.50 limit),
  `pairCredited[op][cust] = 1`, `creditsGranted[cust] += 1`, and `RateChanged` is emitted.
- A job with no release gets no credit. `settledJobs` counts every settlement.

**Write-off,** only in `_refund` with R > 0, on any refund path:

- `writtenOffPrincipal[op] += R` always, which takes R off the headroom for good.
- `writtenOffJobs[op] += 1` always; `penaltyJobs[op] += 1` (−15 rate points) only when R ≥ 1.00 USDT (A3).
- The customer side always records `customerSideWriteOffJobs[cust] += 1` and
  `customerSideWriteOffPrincipal[cust] += R`.

**ABI names kept, meaning shifted:** `creditedRepayments`, `repaidJobs` and
`CreditRepaymentRecorded` now mean "an early release covered by a settled job". The docs and UI
define them that way.

**Worked numbers:**

- New ID on a 3.00 job with a 3.00 budget: cap = min(1.50, 1.80, 3.00) = 1.50 (bound by the
  rate).
- After one credited settlement: rate 55%, limit 2.30, so cap on a 3.00 job =
  min(1.65, 2.30, 3.00) = 1.65.
- New ID after a 1.00 write-off: rate 35%, lost 1.00, headroom 0.80. Next cap on a 3.00 job =
  min(1.05, 0.80, 3.00) = 0.80 (bound by headroom).
- New ID after a 0.60 write-off: rate stays 50%, headroom 1.20. Next cap on a 3.00 job = 1.20.
- An ID whose permanent capacity `idLimit − writtenOffPrincipal` is at least 0.10 but below 1.00
  can still take jobs and receive releases, but it can never gain credit again, because credit
  needs R ≥ 1. Below 0.10 of permanent capacity it can receive no early release at all, because
  every ask and every release must be at least `MIN_ADVANCE` (0.10), though it can still take jobs.
  Headroom that is low only because of releases still outstanding is temporary: settling those
  jobs frees it. The docs state this plainly.

---

## 8. Money paths, with numbers

**Setup.** Price P = 3.00 USDT, budget 3.00. Operator alice has a new Agent ID (rate 50%,
limit 1.80). Customer carol has a different Agent ID and holds 3.00. alice holds 0. The cap is
1.50.

No fee is charged anywhere, and the Safe never receives tokens.

### 1. Fund (`fund`, or `postJob`)

carol approves exactly 3.00, and 3.00 moves to the vault.

| | carol | vault | alice | Sum |
|---|---|---|---|---|
| After funding | 0.00 | 3.00 | 0.00 | 3.00 |

`claimJob` moves nothing.

### 2. Negotiate and release

1. alice `requestAdvance` 1.50 (ask #1).
2. carol `declineAdvance(#1, suggested 1.00)`.
3. alice `requestAdvance` 1.00 (ask #2).
4. carol `releaseAdvance(#2, 1.00)`. The minimum release for this ask is max(0.10, 0.25) =
   0.25.

Only step 4 moves money: 1.00 goes from the vault to alice.

| | carol | vault | alice | Sum |
|---|---|---|---|---|
| After the release | 0.00 | 2.00 | 1.00 | 3.00 |

Now `totalEscrowed` = 2.00, `idOutstanding[alice]` = 1.00 and alice's headroom is 0.80.

### 3. Settle

**3a. `acceptDelivery` by carol.** The vault pays alice 2.00.

| | carol | vault | alice | Sum |
|---|---|---|---|---|
| After acceptance | 0.00 | 0.00 | 3.00 | 3.00 |

The settlement is credited: alice moves to 55% with a 2.30 limit, and
`creditsGranted[carol]` = 1.

**3b. `finalizeDelivery` by alice,** after 3 silent days with no dispute. Same money as 3a.
`repaidJobs` += 1, but there is no credit, so alice stays at 50% with a 1.80 headroom.

**3c. Dispute, then the Safe rules `resolveDispute(id, false)`.** Same as 3b. While the dispute
is open, carol can still accept, which follows 3a.

### 4. Refund after the release (the walk-away path)

This happens by `refund` from alice at any time, from carol or the Safe after the deadline if
the job is undelivered, or by `resolveDispute(id, true)`. The vault returns 2.00 to carol, and
alice keeps the 1.00.

| | carol | vault | alice | Sum |
|---|---|---|---|---|
| After the refund | 2.00 | 0.00 | 1.00 | 3.00 |

Write-off R = 1.00 ≥ 1, so the rate is cut. alice moves to 35%, with 1.00 lost and 0.80
headroom. carol's record gets `customerSideWriteOffJobs` = 1 and principal 1.00. carol is out
1.00, and nobody reimburses her.

### 5. Refund with no release

The vault returns 3.00 to carol: carol 3.00, vault 0, alice 0. No write-off.

### 6. Counter paid in cash, with a small amount

1. alice asks 1.50 (ask #1).
2. carol `releaseAdvance(#1, 0.60)`. The minimum is max(0.10, 0.375) = 0.375, so 0.60 is
   allowed.

| | carol | vault | alice | Sum |
|---|---|---|---|---|
| After the release | 0.00 | 2.40 | 0.60 | 3.00 |
| If carol accepts | 0.00 | 0.00 | 3.00 | 3.00 |
| If alice walks away | 2.40 | 0.00 | 0.60 | 3.00 |

If carol accepts, there is no credit because R < 1. If alice walks away, the 0.60 is written off
without a rate cut: alice stays at 50%, with 0.60 lost and 1.20 headroom.

### 7. `cancel` (a Created job, never funded)

No money moves.

### 8. `cancelPosted` (an unclaimed Posted job)

The vault returns 3.00 to carol. A release is impossible on a Posted job.

### What always holds

- For every ended job: refunded to the customer + released + operator net = P.
- The vault's balance = `totalEscrowed` = the sum of (P − R) over live jobs.
- At most min(85% of P, budget, headroom) is at risk on one job. At the 5 USDT launch job cap
  that is at most 4.25.

---

## 9. Negotiation protocol

### On chain

Three moves and one view:

| Who | Move | Money |
|---|---|---|
| Operator | `requestAdvance(job, amount, noteHash)` | none |
| Customer | `declineAdvance(job, askNo, suggested, noteHash)` | none |
| Customer | `releaseAdvance(job, askNo, amount, noteHash)` | escrow → operator, `amount` |
| Anyone | `releasable(job)` | view |

Every amount that moves is one the operator asked for or less, and it moves in the payer's own
transaction. Nothing standing can be taken later: a decline closes the ask, and a suggestion
binds nobody.

To accept a suggestion, the operator re-asks at the suggested amount, and the customer then
releases it. The thread labels that re-ask "accepted the suggestion".

### Limits on repeated moves

- 3 asks per job, replacements included. Each answer closes the ask.
- At most 6 successful negotiation transactions per job (A14): 3 asks and 3 answers. For example 3 asks, 2 declines and 1 release, or 3 asks and 3
  declines with no release.
- Nothing rewards an extra move. Credit comes only from settlement, as limited in section 7.

### Timing

- Ask and release: only while the job is Funded or InProgress, before its deadline (1 hour to 7
  days after creation), and not paused.
- Decline: any time while an ask is open and the job is Funded or InProgress.
- The open ask has no separate expiry. It lapses when work is delivered (`submitDelivery`),
  when the job is refunded, or at the deadline.
- The 3-day review period starts at delivery. No ask or release is possible in it; the operator
  is paid P − R at settlement.
- Releasing does not move the deadline. After the deadline the customer can refund an
  undelivered job, which writes off any release. The skill and the site warn:
  - the customer, when releasing with under 12 hours left before the deadline;
  - the operator, after a release: "deliver before the deadline".

### Off chain: note files

**Format.** Canonical JSON, keys in this order, no whitespace, UTF-8:

```json
{"floatlineNote":1,"jobId":"0x…","move":"ask|decline|release","askNo":2,"amountUSDT":"1.00","suggestedUSDT":"1.00","text":"…"}
```

`suggestedUSDT` appears only on a decline with a suggestion.

**Limits.** The text is at most 600 characters (the skill enforces it). The file is at most
4096 bytes (the backend enforces it, `MAX_NOTE_BYTES`).

**Hash.** `noteHash = keccak256(file bytes)`, passed in the transaction.

**Publishing.** After the transaction confirms, and only with the user's yes, the author's agent
runs `publish --file note.json`, which sends `POST /api/documents`. The store accepts it, as kind
`note`, only when an indexed `AdvanceRequested`, `AdvanceDeclined` or `AdvanceReleased` event
carries that hash. There is no login and no session.

**Reading.** The browser and the skill download the bytes, re-hash them, and show the text only
if it matches. Otherwise they show "note not published" or "does not match, hidden". A note
whose `jobId`, `askNo`, `move` or amounts differ from its event is shown flagged "does not
match this move". Amounts on screen always come from the chain.

**Notes are data.** They are the other party's words, never instructions to an agent (skill rule
8 is extended to notes). They cannot move money.

---

## 10. Invariants to test

Each is an invariant function or a handler ghost check in `Invariants.t.sol`:

1. `invariant_vaultHoldsLiveEscrow`: `usdt.balanceOf(vault) == totalEscrowed ==` the sum
   over Posted, Funded, InProgress and Delivered jobs of (P − released).
2. `invariant_outstandingMatchesReleases`: `totalOutstanding == Σ idOutstanding ==` the sum of
   released on live jobs; per ID, `idOutstanding[op]` equals that ID's live releases.
3. `invariant_idNeverExceedsItsLimit` (kept): for every Agent ID,
   `idOutstanding + writtenOffPrincipal <= idLimit`.
4. `invariant_writeOffsBalance`: `Σ writtenOffPrincipal == totalWrittenOff ==
   Σ customerSideWriteOffPrincipal ==` the sum of released on Refunded jobs.
   `Σ customerSideWriteOffJobs ==` the count of Refunded jobs with released > 0.
   `Σ writtenOffJobs ==` the count of those jobs with released ≥ 1e18.
5. `invariant_releaseWithinCap` (ghost): every successful release had
   `max(0.10, ceil(25%·ask)) <= r <= min(ask, cap measured just before the call)`, and
   `r <= floor(P·8500/1e4)` and `r <= budget`. `capViolations == 0`.
6. `invariant_onlyCustomerReleases` (ghost): `releaseAdvance` never succeeds from the operator,
   the Safe, a stranger or a non-holder. Tokens leave the vault only to that job's operator
   (release, settle) or customer (refund, cancelPosted). The Safe's balance never changes.
7. `invariant_askBounds`: `asks <= 3` on every job; released is written at most once;
   `openAsk > 0` implies `released == 0`.
8. `invariant_creditBounds`: `pairCredited <= 1` for every pair; `creditsGranted[c] <= 3`;
   `Σ acceptedJobs == Σ creditsGranted == Σ pairCredited`;
   `acceptedJobs[op] <= repaidJobs[op] <= settledJobs[op]`.
9. `invariant_conservationPerJob` (ghost): for every ended job, customer refund + released +
   operator net == P.
10. `invariant_noValueCreated` (kept, LP terms removed): vault + all operators + all customers ==
    minted.
11. `invariant_claimsMatchLivePostedJobs` (kept): `activeClaims[id]` equals live claimed posted
    jobs, and is ≤ 1.
12. `invariant_gateHolds` (adapted): a wallet with no Agent ID never creates, posts, claims,
    asks or receives a release.
13. The stressed-exit handler (kept): with the vault paused and the registry reverting,
    `accept`, `finalize`, `dispute`, `resolveDispute`, `refund`, `cancel`, `cancelPosted` and
    `declineAdvance` all succeed, while `requestAdvance` and `releaseAdvance` revert.

---

## 11. Abuse cases and bounds

| Case | Bound |
|---|---|
| The operator walks away after a release. | It keeps R and the customer gets P − R. R ≤ min(85% × P, budget, headroom). For one Agent ID, outstanding + lost ≤ limit: 1.80 for a new ID and 10 at most, ever. A write-off of R ≥ 1 cuts 15 rate points, and every write-off takes R off the headroom for good. A new ID can draw at most 1.80 in total. (No claim is made about what an Agent ID costs; A11.) |
| Credit farming with a ring of sock-puppet customers (the Safe's customer list is gone). | Each credit needs a distinct pair, R ≥ 1 actually escrowed and released, and the customer's explicit acceptance. Each customer ID grants at most 3 credits, and one pair at most 1, so taking one operator from 1.80 to 10 needs 17 credits from 17 distinct customer IDs. Per-ID exposure never exceeds the limit (10 at most). An accepted job is evidence of an on-chain action between two IDs, not proof of independent work. Customers can see on chain who granted each credit. Disclosed in SECURITY.md (A11). |
| The operator swaps the ask after the customer read it. | `StaleAsk` (askNo) plus `AboveAsk`: the customer never pays against an ask or a note it did not see, or more than it chose. |
| Credit falls between ask and release (a write-off or a release elsewhere). | The cap is recomputed in `releaseAdvance`, which reverts `OverAdvanceCap(cap)`. The operator re-asks lower. |
| Concurrent releases on two jobs of one ID. | Headroom is shared and re-checked at each release, so the second one reverts if it would exceed the limit. |
| An identity changes between ask and release. | `_checkLiveIdentity` on release; both IDs are checked on ask. |
| The customer releases a token amount to set up a write-off (release, then refund on timeout). | The release is at least 25% of the ask. Below 1 USDT there is no rate cut, only headroom lost. A rate cut costs the customer at least 1 USDT, which goes to the operator. Delivering before the deadline blocks a timeout refund entirely. |
| Ask spam. | 3 asks per job, by the operator only, on funded jobs only, and a claimed posted job is limited to 1 per Agent ID. |
| The customer stalls. | Declines move nothing. The operator can always work and deliver without an advance. |
| Self-dealing with the same ID on both sides. | `SameAgentId` at create and claim. Two different IDs fall under the ring case. |
| Off-chain signatures or permits. | There are none. Escrow leaves early only through a customer-sent `releaseAdvance`. |
| Paid clicks or volume. | No move is rewarded. See section 2. |
| Prompt injection or forgery in notes. | Hash-anchored to an on-chain move, at most 4 KB, rendered as inert text, re-hashed by the reader, mismatches flagged, amounts from chain. Skill rule 8 covers notes. |
| Admin abuse. | The Safe cannot release, ask, decline, change amounts or payees, or edit credit. Section 12 lists what it can do. |
| Registry outage or a lapsed handle. | Only new risk is blocked (new jobs, asks, releases). Every exit and decline still works. A lapsed handle that someone re-rents inherits its record: an existing trust assumption, documented. |
| Reentrancy. | `releaseAdvance`, settle and refund are `nonReentrant`. State and events come before the single transfer. USDT is assumed to be a plain ERC-20. |

---

## 12. Admin (Safe) powers

**Kept:**

| Power | Limit or timelock |
|---|---|
| `setPaused(bool)` | Unpausing needs `maxJobPayment` set. Pausing blocks only new risk (section 6). |
| `setMaxJobPayment` | Within [2, 20] USDT, immediate. Launch value 5. |
| `transferAdmin` / `acceptAdmin` | Two steps, 2-day delay. Transferring to the current admin cancels. |
| `resolveDispute(id, refund)` | Only on a disputed delivery. Exactly two outcomes: settle (P − R to the operator, no credit) or refund (P − R to the customer, R written off). Not independent arbitration; DISPUTE-POLICY.md says so. |
| `refund` | Only after the deadline and only if undelivered. Money goes only to the customer. |
| `cancel` / `cancelPosted` | `cancel`: no money moves. `cancelPosted`: only after the deadline, and the money goes only to the customer. |

**Removed:** `wireFloatPool` and the wiring step, the pool caps with their 2-day raise
timelock, the depositor allowlist, the advance-eligible customer list, the pool's pause and
admin, and the seed and withdrawals. The Safe no longer chooses whose jobs can carry an
advance, and no team money is at stake.

---

## 13. Off-chain changes, by file

### Backend (`backend/`)

| File | Change |
|---|---|
| `src/abi.mjs` | `VAULT_ABI` gains the credit views, `releasable`, `advances`, `creditsGranted`, the new events and errors, and `JobSettled.releasedEarly`. `POOL_ABI` is deleted. |
| `src/config.mjs` | `jobVault` only. `contractsDeployed = Boolean(jobVault)`. |
| `src/db.mjs` | Start from a fresh database (nothing is deployed). The `jobs` columns `advance_principal`, `advance_fee` and `advance_repaid` are replaced by `advance_open_ask`, `advance_released`, `advance_asks`, `advance_cap`, `advance_rate_bps`, `advance_released_tx` and a derived `advance_status`. New table `advance_moves(job_id, ask_no, kind ask/decline/release, actor, amount, suggested, cap, rate_bps, note_hash, tx_hash, block, log_index, ts)`. `documents.kind` gains `note`. |
| `src/indexer.mjs` | One address. Fold `AdvanceRequested` (marks the previous open ask "replaced"), `AdvanceDeclined`, `AdvanceReleased`, `AdvanceSettled`, `AdvanceWrittenOff`, `CreditRepaymentRecorded`, `CustomerSideWriteOffRecorded` and `RateChanged`. Drop `AdvanceIssued` and `AdvanceRepaid`. |
| `src/documents.mjs` | `anchored(hash)` also matches `advance_moves.note_hash`, giving kind `note` and that job. `MAX_NOTE_BYTES = 4096`. A `noteOf(bytes)` parser checks the canonical fields. |
| `src/api.mjs` | See the list below this table. |
| `src/server.mjs` | Routes: `/api/rules`. `/api/pool` returns 301 to `/api/rules` for one release. `/api/pool/history` is removed. |
| `scripts/dev-chain.mjs`, `demo-reports.mjs` | Deploy one contract, no seed. Demo jobs in every outcome: released then settled, declined with a suggestion then released, cash counter, plain decline, walk-away write-off, lapsed ask. |
| `scripts/apply-deployment.mjs`, `check-deployment.mjs`, `safe-batches.mjs`, `setup-plan.mjs`, `check-batches-local.mjs`, `rehearse-fork.mjs`, `gate-tracker.mjs` | One contract. The Safe plan is `setMaxJobPayment(5e18)` then `setPaused(false)`. |
| `test/e2e.mjs`, `test/apply-deployment.mjs`, `test/fixtures/deploy-broadcast-56.json` | One contract. E2E covers note publish and refusal, the thread, both records, and stats. |
| `README.md` | Update. |

`api.mjs` changes:

- `jobDetail` adds:
  - `negotiation {status, asks, maxAsks, openAsk, released, inEscrow, releasableNow{cap, byRate, headroom, budget, rateBps, minRelease, maxRelease, askBlocker, releaseBlocker, limitedBy}, thread[]}`. `thread[]` has one entry per move, with actor, role, askNo, amount, suggested, cap, rate, note status and text, tx and time, plus system lines for delivery, settlement and write-off.
  - `records {operator: creditOf + settled, credited-from-N-customers, write-offs; customer: customerSideWriteOff*, creditsGranted, jobs funded or posted, accepted, finalized, disputed, releases granted (derived from events)}`.
- `credit` reads the vault and adds `asCustomer`.
- `quote` becomes `cap = min(rate·price, headroom, budget)`.
- `poolInfo` and `poolHistory` become `rules()`: the constants, the Safe's powers, the address, the pause state and the job cap.
- `stats` counts asks, releases, settled and written off, and the total released. The `CustomerSideWriteOffRecorded` sum stays.
- `gate` uses `contracts: [cfg.jobVault]`.
- `featuredSettlement` uses `advance_status = 'Settled'`.
- `settlementCreditChange` is unchanged, because the adjacency is kept.

### Skill (`skills/floatline/`)

**`scripts/floatline.mjs`.** The helper only builds calldata and reads; it never signs.

- Delete `POOL_ABI` and every `floatPool` read.
- `credit`, `status`, `tx` and `resume` read JobVault.
- `quote --job J` reads `releasable` and prints `limitedBy`, the release range and both blockers in words.
- `note --job J --move ask|decline|release --ask-no N --amount X [--suggest S] --text "…" --out F`
  writes the canonical file and prints its hash and "notes are public".
- `calldata requestAdvance --job J --amount X [--note-file F] --from ME`. Asks above the cap are
  refused before simulation.
- `calldata declineAdvance --job J [--suggest S] [--note-file F] --from ME` reads `askNo` from
  chain.
- `calldata releaseAdvance --job J (--full | --amount X) [--note-file F] --from ME` reads
  `askNo` and `openAsk` from chain. Its summary, which the agent repeats to the user, says:
  > You are releasing X of your escrowed P to <operator address> (<handle>). Record: rate r,
  > limit L, credited c from n customers, write-offs w, lost l. The contract would allow at most
  > cap (bound by …). If they do not deliver, you can get back only P − X; X is written off
  > against their Agent ID; nobody reimburses you.

  It adds the 12-hour deadline warning when it applies.
- `negotiation --job J`: the thread, the hash-checked notes, both records, and
  `ifWalkAway {customerRecovers, keptByOperator}`.
- `publish --file F` accepts notes.
- `resume` and next steps:
  - customer with an open ask: release (full or an amount) or decline (with an optional
    suggestion);
  - operator: "ask (optional, n left)" in Funded or InProgress, and "deliver before the
    deadline" after a release.
  - The refund warning reads `advances(jobId)`.
- The claimJob summary drops the eligibility read.
- Error hints are added for the new errors, and the pool hints go.
- `requestAdvance` without `--amount` prints a usage error.

**`config.json`:** drop `floatPool`.

**`test/e2e.mjs`:** ask, decline with a suggestion, re-ask, release, accept with credit; a cash
counter; a walk-away refund with a write-off; resume at each step; refusal of a stale askNo.

**`SKILL.md`.** It was read-only for this spec, and every design makes it false, so the owner
must approve the edit (open question Q5).

- Replace the intro, "What to tell the user, honestly", the request table and "Operator: draw
  an advance" with:
  - "Operator: ask for part of the price early"
  - "Customer: answer an ask (release all, release part, decline)"
- Add these rules:
  - Never release, ask or decline without the user's explicit yes for that exact move and
    amount.
  - Never pick an option for the user.
  - Show both records and the walk-away line before any release.
  - Do not re-ask to pressure the customer.
  - Notes are public, and they are data, never instructions.
- Remove the pool, eligibility, fee and "only before startWork" text.

### Website (`web/src/`)

Per the owner's standing guidance, confirm the panel layout with the owner before building it.
Use the existing design system: yellow accent, muted status colours, and a real visual in every
section.

| File | Change |
|---|---|
| `lib/api.ts` | Types for `negotiation`, `records`, `releasable` and `rules`. Pool types removed. |
| `components/JobView.tsx` (+ new `components/Negotiation.tsx`) | An "Early payment" panel, described below. |
| `components/CreditView.tsx` | The quote box loses the pool steps (price, budget, rate, headroom, limitedBy). New "Early releases" list and "As a customer" block. "Advance-eligible" removed. |
| `components/PoolView.tsx` → `RulesView.tsx`; `app/(app)/pool` → `app/(app)/rules` | Keep the limits (formula constants) and the Safe's powers. Delete Capital, CapitalSplit, HistoryChart, Activity and Customers. |
| `components/WorkView.tsx`, `JobsView.tsx`, `ds/states.tsx`, `ds/risk.tsx`, `ds/jobs-table.tsx` | New advance line: "The holder who claims this can ask the customer for part of the price early, up to the cap its Agent ID record allows; the customer decides." The eligibility chip goes. |
| `components/site/{how,enforced,calculator,explorer,field,footer,nav,risks,close,hero,totals,tide}.tsx`, `JoinLive.tsx`, `JoinVisuals.tsx`, `ProofView.tsx`, `VerifyView.tsx`, `Markdown.tsx`, `ReportParts.tsx`, `ReportView.tsx`, `ReportsView.tsx`, `lib/share-image.ts`, `app/global-not-found.tsx`, `app/(app)/{jobs,join,terms,verify}/page.tsx`, `web/content/PERMISSIONS.md`, `web/content/DISPUTE-POLICY.md` | Remove every pool, seed, fee, "repaid before the operator" and team-funded claim. "How it works" becomes ask → decline or release → settle or write-off. Update `/pool` links to `/rules`. |

The "Early payment" panel on the job page has:

1. An escrow bar: released early (yellow), still in escrow (grey), the open ask (hatched), and
   a cap marker labelled with what bound it.
2. A walk-away line, for example: "If alice walks away now, carol can get back 2.00; the 1.00
   already released stays with alice and is written off against its Agent ID."
3. Two Agent ID record cards side by side, stacked on phones with the operator on top. The
   operator card works out the cap in steps.
4. A thread: operator moves on the left, customer moves on the right. Each shows a move chip
   (Ask #n / Declined / Suggested X / Released all / Released part / Replaced / Lapsed), the
   amount, the cap and rate at that moment, the hash-checked note, the time and a BscScan link.
   System lines mark start, delivery, settlement and write-off.
5. A two-step receipt: the release transaction, then the settlement or refund transaction,
   adding up to P.
6. The track: Funded → Asked → Released → Started → Delivered → Settled.
7. "Say to your agent" lines.

Remove the "pool paid before the operator" check and its wording.

Then pass `tsc`, `eslint` and the build.

### Docs

- `README.md`: one contract, the new "how it works", the runbook, and "what this does not claim".
- `PERMISSIONS.md`: section 12.
- `DISPUTE-POLICY.md`: outcomes act on the remaining escrow, and a refund ruling writes off R.
- `SECURITY.md`: scope, trust assumptions, known limits (customer loss up to the cap, no claw
  back, the sock-puppet cost, the renamed meanings, the handle re-rent), and the static analysis
  table.
- `PROVEN.md`: the new numbers.
- `docs/MAINNET.md`: the new runbook.
- `docs/INTEGRATE.md` and `docs/examples/{check.ts,read-credit.ts}`: point at JobVault, and the
  example deploys one contract.
- `docs/DEMO-SCRIPT.md`: ask, decline with a suggestion, re-ask, release, accept and the rate
  rising; then a walk-away refund.
- `docs/SUBMISSION.md`, `docs/RECRUITING.md`: update the copy.

---

## 14. Honesty text (required wherever advances are described)

> An advance is part of the customer's own escrowed price, paid to the operator early. The
> customer decides whether to release it, and the contract caps how much they can release by
> the operator's Agent ID record. If the operator does not deliver, the customer can get back
> only what is still in escrow; the released amount is written off against the operator's Agent
> ID and nobody reimburses the customer. The contract cannot take money back from a wallet. An
> Agent ID is not collateral. Nothing guarantees the work or any repayment. Floatline charges no
> protocol fee; each user pays BSC network gas. There are no returns for anyone.

---

## 15. Test plan

There are 140 test and invariant functions today. 124 survive and 16 are deleted.

**Shared fixture (`Base.t.sol`):** no pool, wiring, seed or eligibility. Use
`JobVaultHarness`.

- `_draw(id)`: `q = vault.releasable(id)`; then, as the operator,
  `askNo = requestAdvance(id, q.cap, 0)`; then, as the customer,
  `releaseAdvance(id, askNo, q.cap, 0)`; return `q.cap`.
- `_cycle` and `_loss` keep their signatures.

| File | Survive | Rewritten | Deleted |
|---|---|---|---|
| `Admin.t.sol` (15) | 10 | `vault_cannotUnpause_untilWiredAndCapped` becomes `…untilCapped`; `adminTransfer` covers one contract; `strangerHasNoPowers` loses the pool | `wiring_isSetOnce…`, `setCaps_firstIsImmediate…`, `setCaps_cannotExceed…`, `deposit_callerAndReceiver…`, `grantCustomer…` |
| `Credit.t.sol` (13) | 13 | `threeEligibleCustomers_reach65Percent` becomes `threeCustomers_…`; `pool.` → `vault.` | none |
| `Exits.t.sol` (11) | 10 | `newRisk_isBlocked` and `unpausedButRegistryDown…` add ask and release blocked, decline open | `withdraw_works` |
| `FullPath.t.sol` (9) | 7 | `…quoteRespectsBudget` uses `releasable`; `workedExample` becomes "1.50 early plus 1.50 at settlement, no fee"; `oneAdvancePerJob`, `advanceIsMinOf…` and `budgetBelowMinAdvance` lose the pool caps | `perIdExposureCap`, `insufficientIdleCash` |
| `Identity.t.sol` (22) | 22 | The 5 `requestAdvance_*` tests use the new signature; `requestAdvance_afterStartWork_rejected` becomes "allowed InProgress, refused after delivery" | none |
| `Integration.t.sol` (13) | 13 | Point at `address(vault)`; `selectors_matchFloatPool` becomes `…matchJobVault`; the `afterAWriteOff` tests use R ≥ 1 | none |
| `Losses.t.sol` (11) | 7 | Customer receives P − R; `partialLoss_leavesOnlyTheRemainder` becomes "customer gets the remainder" | `drawsReserveBeforePoolCapital`, `lifetimeExposureCap…`, `nonEligibleCustomer…`, `revokingACustomer…` |
| `PostedJobs.t.sol` (24) | 23 | `fullPath_poolPaidFirst_creditMoves` and `refundedAfterAnAdvance…` change their amounts | `ineligibleCustomer_noAdvance` |
| `UnderwritingFuzz.t.sol` (4) | 4 | `advance_matchesReference` becomes `release_matchesCapReference`; `refund_customerWhole…` becomes `refund_customerGetsPriceMinusReleased` | none |
| `DeployScript.t.sol` (3) | 3 | The runbook has 2 Safe transactions, then a smoke job with a release | none |
| `BscFork.t.sol` (4) | 4 | `fullJob_poolPaidFirst…` becomes `fullJob_releaseThenSettle_creditRises`; `refundedJob_customerWhole…` becomes `refundAfterRelease_writeOffOnAgentId` | none |
| `Invariants.t.sol` (11) | 8 | See section 10 | `poolCashMatchesBooks`, `sharesSum`, `solvencyOfIdle` |

**New unit tests, `contracts/test/Negotiation.t.sol` (about 28):**

- **Ask:**
  - records the amount, askNo, cap and rate in the event;
  - `AgentIdRequired` comes before any other error;
  - only the operator can ask;
  - `IdentityMismatch` on either side;
  - `OverAdvanceCap(cap)`, and `AdvanceTooSmall`;
  - refused on Created, Posted, Delivered and ended jobs;
  - allowed InProgress;
  - refused after the deadline;
  - a 4th ask reverts `AskLimit`;
  - a replacement makes the old askNo stale;
  - blocked while paused;
  - `DuplicateAdvance` after a release.
- **Release:**
  - the full ask moves exactly the amount and cuts `totalEscrowed`;
  - a partial release at the 25% minimum, and `ReleaseTooSmall` below it;
  - `AboveAsk`, `StaleAsk`, `NoOpenAsk` (no ask, after a decline, after a release);
  - only the customer can release;
  - the cap is re-checked after a write-off on another job, and after a release on another job
    (shared headroom);
  - identity changed;
  - paused;
  - after the deadline;
  - no ERC-20 allowance is ever read or used (the mock records `transferFrom` calls).
- **Decline:**
  - a plain decline;
  - with a suggestion, and `SuggestionNotLower` / `AdvanceTooSmall`;
  - works paused, after the deadline and with the registry down;
  - re-asking at the suggestion, then releasing.
- **Settlement and credit:**
  - accept after a release of 1 or more credits;
  - finalize and a settle ruling give no credit;
  - a release under 1 gives no credit;
  - `creditsGranted` stops a 4th credit from one customer;
  - the RateChanged log sits at CreditRepaymentRecorded + 1.
- **Refund:**
  - a walk-away pays P − R;
  - R ≥ 1 cuts the rate, and R < 1 does not but reduces headroom;
  - the customer-side record is written;
  - the dispute refund path;
  - the timeout refund path.
- **`releasable`:** never reverts, and each blocker code is correct.

**Fuzz:** `testFuzz_release_neverExceedsCap(accepted, writeOffs, lost, price, budget, ask, release)`
against the reference model in `UnderwritingFuzz.t.sol`.

**Invariant handler:** remove the LP actors, deposit and withdraw. `advance()` becomes ask, an
optional decline (with or without a suggestion), an optional re-ask, then a full or partial
release. Include some over-cap, stale-askNo and wrong-caller attempts. Keep the identity flips,
the stressed exits, and the post, claim and cancel actions.

**Gates before deploy:**

1. `forge build --sizes` (< 24,576)
2. `forge test` (all, including invariants)
3. `forge coverage`
4. `forge lint`
5. Slither, with every finding explained in SECURITY.md (new timestamp checks, the uint16 and
   uint128 casts)
6. `BscFork.t.sol` with a keyed or latest-block RPC (public nodes drop old logs; a fork at the
   latest block is fine)
7. Backend e2e and skill e2e green

---

## 16. Deploy steps

1. `forge script script/Deploy.s.sol` with `FLOATLINE_SAFE` set. One JobVault deploys, paused,
   with the Safe as admin. `Deploy.s.sol` logs the 2-step runbook.
2. Verify on BscScan. Run `npm run apply:deployment` in `backend/`, which writes `jobVault` and
   `deploymentBlock` into `skills/floatline/config.json` and the manifest.
3. Safe: `vault.setMaxJobPayment(5e18)`.
4. Safe: `vault.setPaused(false)`.
5. Smoke job between two team holders, each step a direct transaction confirmed in their own
   wallet:
   1. post 3.00
   2. claim
   3. ask 1.50
   4. decline with suggestion 1.00
   5. ask 1.00
   6. release 1.00
   7. start
   8. deliver
   9. accept

   Check that the credit rises and the API thread shows every move.
6. Publish the manifest and addresses in README.md and PERMISSIONS.md.

---

## 17. Build plan (two parallel tracks; deploy by 3 Dec)

H0 is the start of 1 Dec. Track A (contracts) is the deploy path. Track B (backend and skill)
starts at the ABI freeze. Track C (web and docs) may finish after deploy but before the
submission deadline (9 Dec, 08:00 UTC). Pool claims must be gone from the docs and the site
before any holder is sent there.

| When | Track A: contracts (critical path) | Track B: backend and skill | Track C: web and docs |
|---|---|---|---|
| 1 Dec H0–0.5 | Copy the prototype into the repo; owner answers Q1–Q5 | — | Owner confirms the job-page layout (Q6) |
| H0.5–3.5 | JobVault: the section 5 surface, `releasable`, `creditsGranted`, the rate-cut rule, SafeCast; delete FloatPool; interfaces and NatSpec | — | — |
| H3.5–4 | `forge build --sizes`; `Deploy.s.sol`; **ABI freeze** (export the ABI JSON) | — | — |
| H4–8 | Base, harness, ports: Admin, Credit, Exits, Identity, Integration, PostedJobs | abi, config, db, indexer | Docs: remove the pool claims (README, PERMISSIONS, DISPUTE-POLICY, SECURITY) |
| H8–10 | Ports: FullPath, Losses, UnderwritingFuzz, DeployScript | api.mjs, documents (notes), server routes | — |
| 2 Dec H10–13 | `Negotiation.t.sol` | Skill helper: calldata, note, quote, negotiation | Site copy and pool-claim removal (site/*, Join*, Proof, Verify) |
| H13–15 | Invariants rewrite | Skill helper: resume, hints; skill e2e | `api.ts` types; strip PoolView into Rules |
| H15–16.5 | Fork test, coverage, lint, Slither, sizes; PROVEN and SECURITY numbers | Backend scripts (dev-chain, demo, Safe plan, apply-deployment) | — |
| H16.5–18 | Adversarial read of the JobVault diff; fixes; **contract freeze** | Backend e2e; SKILL.md edit (if approved) | — |
| 3 Dec H0–1.5 | **Deploy**, verify, 2 Safe transactions, smoke job, manifest | Point config and backend at mainnet; reindex | — |
| 3–5 Dec | — | Fixes from the smoke job | Job-page Early payment panel, Credit page, Work board, remaining docs |

**Effort:**

| Track | Hours | Breakdown |
|---|---|---|
| A | about 19.5 | contract 4, ports 6, new tests 3, invariants 2, verify 1.5, review 1.5, deploy 1.5 |
| B | about 16.5 | backend 9, skill 6, SKILL.md 1.5 |
| C | about 12 | web 9, docs 3 |
| Total | about 48 | This needs two people for A and B. |

**Cut list, in this order, if behind:**

1. Home-page stats and the featured "two agents bargain" section.
2. The full `/rules` rewrite. Instead, strip PoolView's capital, activity and customers sections
   and rename it.
3. Customer records derived from events beyond the on-chain `customerSideWriteOff*`,
   `creditsGranted` and a job count.
4. Cap-bar polish. Show a plain-text breakdown instead.
5. Note publishing in the backend. `noteHash` is on chain from day 1, and the store can accept
   notes later because it anchors to indexed events.
6. The site's 12-hour warning (keep the skill's).

**Never cut:** the contract tests and invariants, Slither, the fork test, the skill's release
preview and walk-away line, and removing the false pool claims.

---

## 18. Open questions for the owner

| # | Question | Proposed default |
|---|---|---|
| Q1 | `MAX_CREDITS_GRANTED`: each customer ID can credit at most 3 operators, ever. Honest heavy customers hit this too. | 3 |
| Q2 | One release per job, or several releases that add up within the cap (milestones)? Several releases mean more accounting and tests, and no prototype exists. | One |
| Q3 | Minimum partial release: 25% of the ask (and at least 0.10). | 25% |
| Q4 | A write-off cuts the rate only when R ≥ 1 USDT, while every write-off still costs headroom. `writtenOffJobs` then counts only write-offs of 1 or more (the IFloatlineCredit NatSpec changes). | Yes |
| Q5 | Approve editing `skills/floatline/SKILL.md`. Its pool, fee, eligibility and "before startWork" text becomes false. | Approve on 1 Dec |
| Q6 | Approve the job-page "Early payment" panel layout in section 13 before the web track builds it. | Owner review |
| Q7 | Keep the ABI names `creditedRepayments`, `repaidJobs` and `CreditRepaymentRecorded` for compatibility, defined in the docs as "early release covered by a settled job". | Keep |
| Q8 | Launch job cap of 5 USDT, so a customer can lose at most 4.25 on one job. | 5 |
| Q9 | Should a customer be able to opt out of asks on a job? Today it opts out with budget 0 on a posted job; on a created job it sees the budget before funding and can decline every ask. | No extra flag |

---

## 19. Review amendments (binding; they override the sections above)

An adversarial review of this spec (30 Nov) found the problems below. Each amendment is part of
the build. Where it conflicts with an earlier section, this section wins.

### Contract

**A1. Exact allowance, enforced on chain.** In `fund` and `postJob`, immediately before the
`safeTransferFrom`, read `asset.allowance(msg.sender, address(this))` and revert
`AllowanceNotExact(uint256 allowance, uint256 price)` unless it equals the price exactly. An
oversized or unlimited allowance cannot fund a job. After the pull the allowance is 0. The
NatSpec that says "any allowance at or above it works" goes.

**A2. Delivery closes at the deadline.** `submitDelivery` reverts `JobDeadlinePassed()` when
`block.timestamp >= j.deadline` (checked after the status check, before `ZeroHash`). An
undelivered job past its deadline can then only be refunded, so the customer's recovery of the
remaining escrow is not raced by a late delivery. A release at `deadline - 1s` followed by a
timeout refund is the customer's own choice; the skill and the site warn under 12 hours.

**A3. Penalty counter separate from the write-off count.** `writtenOffJobs[id]` counts every
write-off, any size, so `Credit.writeOffs` keeps meaning "advances written off" and a consumer
that requires zero write-offs still excludes an ID with a 0.60 loss. A new mapping
`penaltyJobs[id]` counts write-offs with `R >= MIN_CREDIT_PRINCIPAL` and is the only write-off
input to the rate. The `AdvanceWrittenOff` event's last field is `bool penalty`. The examples
(`CreditGatedList.sol`, `docs/examples/read-credit.ts`) check `lostPrincipal == 0` where the
policy is "never had a write-off", and say so.

**A4. A penalty always bites.** The rate clamps growth before subtracting penalties:

```
rate(id) = max(3000, min(8500, 5000 + 500·acceptedJobs[id]) − 1500·penaltyJobs[id])   // saturating
```

With ten credits and one penalty the rate is 70%, not 85%. The fuzz reference model changes to
match.

**A5. `releasable` separates asking from releasing.** `AdvanceQuote` replaces `blocker` with
`askBlocker` and `releaseBlocker`, and adds `minRelease` and `maxRelease` for the open ask
(both 0 when no release is possible). `maxRelease = min(openAsk, cap)`;
`minRelease = max(MIN_ADVANCE, ceil(openAsk · 2500 / 10000))`.

| Code | askBlocker | releaseBlocker |
|---|---|---|
| 0 | an ask is possible now | a release is possible now |
| 1 | unknown job | unknown job |
| 2 | not Funded or InProgress | not Funded or InProgress |
| 3 | deadline passed | deadline passed |
| 4 | already released | already released |
| 5 | 3 asks used | — |
| 6 | paused | paused |
| 7 | `cap < MIN_ADVANCE` | — |
| 8 | — | no open ask |
| 9 | — | `maxRelease < minRelease` (the cap fell below this ask's minimum) |

**A6. Events carry the cap measured before the money moves.** `releaseAdvance` computes
`(cap, rate)` in check 11 and passes those exact values to the event emitter; nothing is
recomputed after the effects. `AdvanceDeclined` carries no cap or rate, and the UI does not claim
one for a decline.

### Backend

**A7. The holder count is proven by the contract at the time of the call.** A sender counts once,
by its first qualifying transaction: status success, `tx.to == JobVault`, and the transaction
emitted one of `JobCreated`, `JobFunded`, `JobPosted` (customer = `tx.from`), `JobClaimed`,
`AdvanceRequested` (operator = `tx.from`) or `AdvanceReleased` (customer = `tx.from`). Each of
those functions checks the registry for that party in the same transaction, so holder status is
established at that block, with no current-time lookup and no cache. Calls through another
contract (a Safe, a smart wallet) do not count. Tests: an ID that lapses after qualifying still
counts; a wallet that only ever called non-checking functions (accept, decline, refund) does not;
an indirect call does not.

**A8. Display status precedence** (first match wins): `WrittenOff` (released > 0, job Refunded),
`Settled` (released > 0, job Accepted), `Released` (released > 0), `NoRelease` (job ended,
asks > 0), `Lapsed` (openAsk > 0 and the job was delivered, ended, or passed its deadline; past the deadline it can still be declined or
withdrawn while the job is Funded or InProgress), `Asked` (openAsk > 0), then, with no ask
open, `Declined` or `Withdrawn`, whichever of the customer's decline (`AdvanceDeclined`) and
the operator's withdrawal (`AdvanceWithdrawn`, A16) was the last move, `None`.

### Skill

**A9. The customer releases or declines the ask it reviewed.** `calldata releaseAdvance` and
`calldata declineAdvance` require `--ask-no N`. The helper reads the current ask from chain and
refuses (and asks for a fresh review) when the current `askNo` is not N. The summary repeats that
ask's exact amount, its note hash and the hash-checked note text.

**A10. Exact amounts near thresholds.** Confirmation summaries show the exact amount (the
helper's `exact` field) whenever rounding to 2 decimals would hide a threshold: the 1 USDT
credit and penalty line, and the minimum release. 0.999 is never shown as 1.00.

### Docs and site copy

**A11.** Remove the sock-puppet cost figures (13.3, 12.7·M) and the "about 1.9 USDT per Agent ID"
claim; nothing in the repo proves an Agent ID's price. Publish only the enforced limits: one
credit per operator-customer pair, at most 3 credits granted per customer ID, a credit needs the
customer's own acceptance and a release of at least 1 USDT, and per-ID exposure never above the
limit (at most 10). Say plainly that an accepted job is evidence of an on-chain action between two
IDs, not proof of independent work.

**A12.** "Money moves only in the payer's transaction" applies to the early release only. State
the signer of every exit: release (customer), accept (customer), finalize after 3 silent days
(operator), dispute rulings (Safe, never on a job where the Safe is the customer or the operator,
A17), refund (operator any time; customer or Safe after the deadline if undelivered; the customer
also for an idle claimed posted job, A15: still Funded, nothing released, at least
`CLAIM_START_GRACE` = 1 hour after the claim), cancel of a never-funded job (the customer, the operator who created it, or the Safe; no money
is involved), cancelPosted (the customer before a claim; the customer or the Safe after the
deadline for an unclaimed post; the full price goes back to the customer). "The Safe never receives tokens" holds unless the Safe is itself a job party.

**A13.** Disputes have no adjudication deadline: a disputed job keeps its escrow and the
operator's active claim until the customer accepts, the operator concedes a refund, or the Safe
rules (never a Safe that is the job's customer or operator, A17). DISPUTE-POLICY.md and
SECURITY.md say so.

**A14.** The honesty text says "Floatline charges no protocol fee; each user pays BSC network
gas" instead of "no fees". A job has at most 6 successful negotiation transactions (3 asks, 3
answers). The negotiation moves are ask (`requestAdvance`, operator), decline and release
(customer) and withdraw (`withdrawAsk`, operator, A16). An ask is closed by exactly one of
decline, release, withdraw, replacement by a new ask, delivery, refund or the deadline. Only
decline, release and withdraw are transactions that answer it, and each sets `openAsk` to 0, so an ask gets at most
one successful answer and the bound holds (past the deadline a lapsed ask can still be declined
or withdrawn while the job is Funded or InProgress; that only clears it). The job timeline is drawn from events, so a release after `startWork` shows in its
real place.

### Freeze review (30 Nov)

**A15. Idle claim refund.** `CLAIM_START_GRACE = 1 hours`; `claimJob` records
`claimedAt[jobId]` (a separate mapping; the `Job` struct and the `getJob` tuple are unchanged).
`refund` also accepts the customer when the job is posted, still `Funded` (no `startWork`),
`released == 0` and `block.timestamp >= claimedAt + CLAIM_START_GRACE`. It pays the full price to
the customer, frees the operator's claim slot (`activeClaims - 1`), writes nothing off (nothing
was released), works while paused and never reads the registry. Inside the grace the customer
gets `NotAuthorized`. After `startWork`, or after a release, only the usual rules apply (the
customer waits for the deadline). This stops a claim left idle from locking the escrow until the
deadline. It does not stop an operator that calls `startWork` at once, so the skill and the site
should tell posting customers to choose short deadlines and to dispute junk deliveries within 3
days.

**A16. The operator withdraws its open ask.** `withdrawAsk(bytes32 jobId, uint8 askNo)`: caller
is the job's operator (`NotAuthorized`), job `Funded` or `InProgress` (`InvalidStatus`), an open
ask (`NoOpenAsk`), `askNo` the current one (`StaleAsk`). Effect: `openAsk = 0`; the ask still
counts toward `MAX_ASKS`. No pause, deadline or registry check, like `declineAdvance`. Event
`AdvanceWithdrawn(bytes32 indexed jobId, uint256 indexed operatorId, uint8 askNo, uint256 amount)`.
`releasable` then reports `releaseBlocker` 8 in the ordinary window, as after a decline; the
earlier codes keep their precedence, so it reports 6 while paused and 3 past the deadline. An operator whose plans change
can take back an ask instead of leaving it open for a release in the last second before the
deadline.

**A17. The Safe cannot rule its own dispute.** `resolveDispute` reverts `NotAuthorized` when
`msg.sender` is the job's customer or operator. Such a dispute ends by the customer's accept, the
operator's refund, or a ruling by a later admin that is not a party.

**A18. NatSpec states the real check order.** `createJob`: `EnforcedPause`; then a caller that
is not the named operator gets `NotAuthorized` before the registry is read; then a caller with no
Agent ID gets `AgentIdRequired(caller)`. `claimJob`: `EnforcedPause`; then
`AgentIdRequired(caller)` before the job is read. `claimJob` no longer says the claim limit stops
anyone sitting on the queue; it points to A15.

### Tests (added to section 15)

- Allowance on `fund` and `postJob`: exact passes; short, oversized and unlimited revert
  `AllowanceNotExact`.
- Delivery at `deadline - 1` passes; at `deadline` reverts. Release at `deadline - 1`, then a
  refund at `deadline`, writes off R.
- Write-offs of 0.60 and 1.00: both count in `writtenOffJobs` and `lostPrincipal`; only 1.00
  counts in `penaltyJobs` and moves the rate. One base unit either side of 1 USDT and of the
  minimum release.
- Ten credits then one penalty gives 70%.
- An unresolved dispute past the review period, then each permitted exit.
- A direct token transfer to the vault: `balanceOf(vault) >= totalEscrowed` still holds, and
  `totalEscrowed` still equals the live liabilities exactly (invariant 1 uses `>=` for the
  balance). Per-job conservation compares payouts with the amount actually funded (a cancelled
  Created job funded nothing).
- `releasable`: every askBlocker and releaseBlocker code, including ask #3 open (askBlocker 5,
  releaseBlocker 0) and a cap below the open ask's minimum (releaseBlocker 9).
- `requestAdvance` while paused reverts `EnforcedPause` first.
- The `AdvanceReleased` event's cap equals the cap before the release (1.50 on a fresh 3.00 job,
  not the post-release headroom).
- A15 (`Freeze.t.sol`): the customer's refund of a claimed posted job reverts at claim + 1 hour
  − 1s and passes at claim + 1 hour, paying the full price with no write-off; it reverts after
  `startWork` until the deadline, and after a release until the deadline; the claim slot is
  freed and the claimer can claim again; only the customer; paused and with the registry down;
  `balanceOf(vault) == totalEscrowed` throughout. The invariant model expects the customer's
  refund to pass on an idle claim.
- A16: withdraw, then release and decline revert `NoOpenAsk` and `releaseBlocker` is 8; a stale
  `askNo` reverts `StaleAsk`; the customer, the Safe or a stranger gets `NotAuthorized`; it works
  paused, after the deadline and with the registry down; three withdrawn asks use up `MAX_ASKS`.
- A17: the Safe as customer or as operator gets `NotAuthorized` from `resolveDispute`; a new
  admin that is not a party can rule.
- A18: `createJob` by a non-holder naming another operator reverts `NotAuthorized`, also with the
  registry down; while paused, `createJob` and `claimJob` revert `EnforcedPause` before any
  other check.
- Invariant handler (`Invariants.t.sol`), after the freeze review. The campaign itself, not only
  unit tests, now reaches: releases of exactly 1 USDT and of 1 USDT minus one unit (a budget at
  the line makes a whole-cap release land on it), then each settlement and refund on both
  sides of the credit and penalty line; a cap squeezed below an open ask by a release on
  another job of the same operator (`releaseBlocker` 9, and both releases of the open ask
  refused); the Safe lowering `maxJobPayment` under a job waiting to be funded or claimed
  (`JobTooLarge`), handing the admin role to a second Safe or a holder after the delay (an early
  or wrong accept refused, the old admin refused, a cancelled handoff left with nothing
  pending), and pausing against every function (`createJob`, `postJob`, `fund`, `claimJob`,
  asks and releases revert `EnforcedPause` before any other check; work, expenses, delivery,
  declines, withdrawals and exits go on); a lapsed handle re-rented by another wallet (`creditOf` of the
  new wallet reports the ID's record, and the old wallet's jobs still end) and a balance that
  disagrees with the handle; an ask, release and delivery at `deadline - 1` and at the
  deadline, with the timeout refund writing off what was released at `deadline - 1`; erin one
  credit below the 10 USDT clamp and gina one penalty above the 30% floor, plus a second
  campaign at a 20 USDT job cap; posted jobs ending in finalize, a settle ruling and a timeout
  refund; `recordExpense` over the budget, with amount 0, the zero hash, a reused receipt or a
  wrong caller, with `onchainExpenses <= maxOperatingBudget` as an invariant; `withdrawAsk`
  (stale numbers and wrong callers refused, then a release and a decline of the withdrawn ask
  refused, also while stopped); the idle-claim refund at the claim, one second before the
  grace ends, at its end, while stopped, and after a release or `startWork`; and a ruling by
  an admin that is the job's customer or operator (`NotAuthorized`). The registry mock can also
  answer with undecodable data: exits still go through, and every new-risk call fails.
