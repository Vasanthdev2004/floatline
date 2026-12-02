# Security

## Scope

This covers the one contract that holds money, `contracts/src/JobVault.sol`, and the identity
check it inherits, `contracts/src/AgentIdGate.sol`. JobVault holds each job's escrow, the
early releases customers choose to make, and the credit record of every Agent ID. The read-only
interface `contracts/src/interfaces/IFloatlineCredit.sol` and the example in
`contracts/examples/` hold no money.

The backend, the website and the skill hold no private key and cannot move funds. They are
described in [PERMISSIONS.md](PERMISSIONS.md#off-chain-services) and are not covered here.

## Not audited

No third party has audited this contract. It is tested: unit, fuzz, invariant, deploy-runbook
and BSC fork tests. What was run and what it printed is in [PROVEN.md](PROVEN.md). Tests can miss
bugs.

## Trust assumptions

- **The Agent ID registry** (`0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` on BSC). Floatline
  reads `balanceOf` and `handleOf` from it and trusts its answers. It relies on the registry's
  rule of one Agent ID per account to tie credit to one party. If the registry gave two parties
  the same handle, or one party many handles, Floatline would not notice. The registry is read
  only when new risk is taken on: creating, funding, posting or claiming a job, asking for an
  early release and releasing one. Settlement, refunds, disputes, cancellations, declines and
  withdrawn asks never read it, so a registry outage cannot lock funds. A registry that reverts
  is handled as unavailable. A registry that answered with malformed data (for example an empty
  reply where a number is expected) would make the credit views revert instead of returning
  zero; exits still work because they never call it. The registry is a fixed, known contract,
  so this is noted, not guarded.
- **USDT** (`0x55d398326f99059fF775485246999027B3197955` on BSC, 18 decimals). JobVault checks
  18 decimals at deployment. It assumes a plain ERC-20 that moves the exact amount asked. A
  token that charged a fee on transfer, or that stopped transfers to or from the contract, would
  break the accounting or lock funds.
- **The customers.** Each early release is the customer's own decision, sent from its own
  wallet. The contract bounds the amount by the operator's Agent ID record; it does not judge
  whether releasing is wise, and it does not check that the operator spends the money on the
  job.
- **The admin Safe.** It is JobVault's admin. Its powers and their limits are listed in
  [PERMISSIONS.md](PERMISSIONS.md). In short:
  - The Safe decides disputed deliveries, under [DISPUTE-POLICY.md](DISPUTE-POLICY.md). Its
    choice is limited to settling what is still in escrow to the operator, with no credit, or
    refunding it to the customer, which writes off any early release. This is not independent
    arbitration, and the contract sets no deadline for a ruling.
  - The Safe cannot rule on a dispute in a job where it is itself the customer or the operator:
    `resolveDispute` reverts `NotAuthorized` for a job party. Such a dispute ends only when the
    customer accepts, the operator refunds, or a later admin that is not a party rules.
  - The Safe can pause new jobs, new asks and new releases, and set the per-job cap between 2
    and 20 USDT. After a job's deadline it can refund an undelivered job to its customer (which
    writes off any early release) and withdraw an unclaimed posted job to its customer. It cannot
    release, ask, decline or withdraw an ask for anyone, refund an idle claim (only the customer
    can), send escrow anywhere but to that job's own customer or operator, change payouts, edit
    credit records, upgrade the contract, or change the token or the registry.
  - The Safe never receives tokens, unless the Safe is itself a party to the job.

## Known limits

- **A customer can lose up to the cap on one job.** An operator can take an early release and
  then refund the job, or let the deadline pass without delivering. The customer then gets back
  only what is still in escrow. The released amount, at most the least of 85% of the price, the
  job's budget and the operator's headroom (so at most 4.25 USDT at the 5 USDT launch job cap),
  stays with the operator. It is written off against the operator's Agent ID and on the
  customer's record, and nobody reimburses the customer.
- **No claw back.** The contract cannot take money back from a wallet. A write-off is a record,
  not a recovery.
- An Agent ID is not collateral. Nothing is locked against it. Nothing guarantees the work or
  any repayment.
- The contract cannot make an operator spend a release on the job.
- A refund after the deadline, or a dispute the Safe resolves as a refund, writes off any early
  release, whatever the reason the work failed. A release made just before the deadline and
  followed by a timeout refund is the customer's own choice; the skill warns a customer who
  releases with under 12 hours left.
- **An idle claim can be refunded by its customer.** When a posted job has been claimed, the
  operator has not called `startWork` (the job is still Funded), nothing has been released, and
  at least `CLAIM_START_GRACE` (1 hour) has passed since the claim (`claimedAt(jobId)`), the
  customer can refund it before the deadline. Only the customer can; inside the hour it gets
  `NotAuthorized`. The full price goes back to the customer, the operator's one active claim is
  freed, and nothing is written off, because nothing was released. It emits the usual
  `JobRefunded`, works while paused and never reads the registry. A job created directly by its
  operator has no claim, so this does not apply to it.
- **An operator that starts at once keeps the escrow until the deadline.** The idle-claim
  refund stops applying once the operator calls `startWork` or anything is released. An
  operator that claims a posted job and calls `startWork` straight away holds the escrow, and
  its one active claim, until it delivers, refunds or the deadline passes. The customer's
  remedies: choose a short deadline when posting; dispute a junk delivery within the 3-day
  review period (left silent, the operator can finalize it after 3 days and receive what is
  still in escrow, with no credit); and refund the job itself after the deadline if nothing was
  delivered.
- **Withdrawn asks.** Only the job's operator can withdraw its open ask (`withdrawAsk`), and
  only the current one (`StaleAsk` otherwise), while the job is Funded or InProgress. A
  withdrawal moves no money and still counts toward the 3 asks per job; the operator may ask
  again while asks are left and the deadline has not passed. It has no pause, deadline or
  registry check, so it also works paused and past the deadline, where it only clears an ask
  that can no longer be released.
- **Credit is evidence of an on-chain action between two Agent IDs, not proof of independent
  work.** The limits the contract enforces are these: one credit per operator-customer pair,
  ever; at most 3 credits granted by one customer ID, ever; a credit needs the customer's own
  acceptance of the delivery (not a finalize after 3 silent days, not a Safe ruling) and an
  early release of at least 1 USDT that was actually escrowed and released; and an Agent ID's
  outstanding releases plus everything ever written off never go above its limit, which is at
  most 10 USDT. Two Agent IDs controlled by one person can still produce a credit within those
  limits. Every credit names both Agent IDs on chain (`CreditRepaymentRecorded`), so a reader
  can see who granted it.
- **Renamed meanings.** `creditedRepayments`, `repaidJobs` and `CreditRepaymentRecorded` keep
  their names from an earlier version so the ABI did not change. Nothing is lent and nothing is
  repaid by anyone: each now means an early release covered by a settled job. `repaidJobs`
  counts every settlement of a job that had a release, credited or not; `creditedRepayments`
  (the same as `acceptedJobs`) counts those that passed the credit rules; and
  `CreditRepaymentRecorded` is emitted at each such settlement with `credited` true or false.
  `writeOffs` (`writtenOffJobs`) counts every write-off of any size, while only write-offs of
  at least 1 USDT (`penaltyJobs`) lower the rate.
- **A re-rented handle carries its record.** The Agent ID is `keccak256` of the handle. If a
  handle lapses and someone else registers the same handle later, the new holder has the same
  Agent ID and with it the old record, good or bad. Floatline cannot tell the two apart.
- An Agent ID whose permanent capacity (its limit minus everything ever written off against it)
  is at least 0.10 USDT but below 1 USDT can still take jobs and receive releases, but it can
  never gain credit again, because a credit needs a release of at least 1 USDT. Below 0.10 USDT
  of permanent capacity it can receive no early release at all, because every ask and every
  release must be at least 0.10 USDT (`MIN_ADVANCE`), though it can still take jobs. For
  example, a starter ID with a 1.80 USDT limit and 1.75 USDT written off has at most 0.05 USDT
  available, so it can receive no release. Headroom that is low only because of releases still
  outstanding on live jobs is temporary: settling those jobs frees it.
- **Disputes have no adjudication deadline.** A disputed job keeps its escrow, and a claimed
  posted job keeps counting as the operator's one active claim, until the customer accepts, the
  operator concedes a refund, or the Safe rules (a Safe that is the job's customer or operator
  cannot rule; then only a later admin that is not a party can). The idle-claim refund does not
  reach a disputed job, which was started and delivered. If none of them acts, the money stays
  in the contract.
- USDT sent straight to the contract, outside funding or posting a job, belongs to no job, and
  no function moves it out.
- Bytecode limits: a job price between 2 and 20 USDT (the Safe sets the cap within that range;
  the launch value is 5), a release of at most 85% of the price, an Agent ID limit of at most
  10 USDT, 3 asks per job (replaced and withdrawn asks included) and one release per job, a
  claim grace of 1 hour before an idle claim can be refunded, and a deadline between 1 hour and
  7 days after the job is created. Each ask gets at most one answer (a decline, the release or
  the operator's withdrawal), so a job has at most 6 successful negotiation transactions: 3
  asks and 3 answers.
- Validators can move `block.timestamp` by a few seconds. Deadlines, the 1-hour claim grace,
  the 3-day review period and the 2-day admin timelock are long enough that this does not
  matter, except that a transaction sent in the last seconds before a deadline may land after
  it.
- At launch the admin Safe has one signer with a threshold of 1, so a single key, the builder's, signs
  every admin move: pausing, the job cap, dispute rulings and the start of an admin handoff.
  The addresses are in [PERMISSIONS.md](PERMISSIONS.md#deployment).

## Static analysis

Slither 0.11.6 was run on `src/` for the single-contract JobVault, at the code that includes the
idle-claim refund, `withdrawAsk` and the Safe's recusal from its own disputes, with
`slither . --filter-paths "lib/|test/|script/|examples/" --fail-none`. It analyzed 12 contracts
with 102 detectors and reported 17 results: 4 Medium impact (all four false positives, below),
12 Low, 1 Informational and none High. The contract was not changed in response: each result is
explained below. [PROVEN.md](PROVEN.md#static-analysis) records the run. If the contract changes
before deployment, this table is re-run with it.

| Detector | Impact / confidence | Count | Why it stands |
| --- | --- | --- | --- |
| timestamp | Low / Medium | 12 | One result per function that compares against `block.timestamp`, by design: the 2-day admin timelock in `acceptAdmin`; the job deadline in `fund`, `claimJob`, `requestAdvance`, `releaseAdvance`, `releasable` and `submitDelivery`; the wait for the deadline in `cancelPosted`; the 1-hour to 7-day deadline window in `_checkTerms`; the 3-day review period in `finalizeDelivery` and `dispute`; and in `refund` both the deadline and the 1-hour idle-claim grace (`block.timestamp >= claimedAt + CLAIM_START_GRACE`), which is the only comparison new in this run. Every window is an hour or more, so a few seconds of validator drift cannot move money the wrong way, and the tests cover both sides of each boundary (for example a claim plus 1 hour minus 1 second reverts and a claim plus 1 hour succeeds; a deadline minus 1 second and the deadline itself). |
| incorrect-equality | Medium / High | 2 | `balance == 0` on the registry's `balanceOf`, in `_requireAgentId` and `agentIdOf`, decides holder or not. The value is the registry's count of Agent IDs, not JobVault's own token balance and not a number anyone can push to a chosen value, so a strict check is correct. False positive. |
| uninitialized-local | Medium / Medium | 2 | `balance` and `handle` in `_requireAgentId` are assigned in the `try` branch, and every `catch` branch reverts with `RegistryUnavailable`. They are never read uninitialized. False positive. |
| cyclomatic-complexity | Informational / High | 1 | `requestAdvance` scores 12. It is the ordered list of checks from the design: pause, the caller's Agent ID, the job, the caller, both identities, the status, the deadline, one release per job, the ask limit, the minimum and the cap. The order is part of the spec. |

Slither numbers lines in its own way, about 15 lines off the file (it places `refund` at lines
817 to 837; in `src/JobVault.sol` it starts at line 832).

The strict comparisons the contract relies on most were not flagged: the exact allowance in
`fund` and `postJob` (`allowance != price` reverts), which is strict on purpose so that an
oversized or unlimited allowance cannot fund a job, and the ask number in `declineAdvance`,
`releaseAdvance` and `withdrawAsk` (`StaleAsk` otherwise), which is strict so each side answers
or withdraws only the ask it saw.

forge's built-in lint prints 24 warnings during `forge build --force` (forge 1.8.3, the same
source). 13 are `environment-read-across-mutation` in test files. The 11 on `src/` are:

- `unsafe-typecast` (7): each is `uint64(block.timestamp)` or `uint64(block.timestamp + ...)`:
  the admin timelock, `claimedAt` in `claimJob` (new with the idle-claim refund),
  `deliveredAt`, and `terminalAt` in four places. A `uint64` of seconds cannot truncate until
  2^64 seconds after 1970, hundreds of billions of years away. The `uint16` rate and the `uint128` amounts go through
  OpenZeppelin `SafeCast`, which reverts instead of truncating, and are bounded anyway: a rate
  is at most 8500 and an amount at most 20 USDT.
- `missing-events-access-control` (2): `acceptAdmin` emits `AdminTransferred` on the line just
  before it sets `admin` and clears `pendingAdmin`; the lint does not match the event to the
  assignment. False positive.
- `block-timestamp` (1): the admin timelock in `acceptAdmin`; see the timestamp row above. The
  other comparisons carry a `forge-lint` comment that marks them as intended.
- `uninitialized-local` (1): `AgentIdGate.sol` line 36, the same case as Slither's.

## Reporting a problem

Open a private security advisory on the GitHub repository (Security tab, "Report a
vulnerability"). If that is not available to you, open an issue that says a security problem
exists, without the details, and I will arrange a private channel. Please do not post an
exploit publicly before it is fixed.
