# Security

## Scope

This covers the two contracts that hold money, `contracts/src/JobVault.sol` and
`contracts/src/FloatPool.sol`, and the identity check they share,
`contracts/src/AgentIdGate.sol`. The read-only interface `contracts/src/interfaces/IFloatlineCredit.sol`
and the example in `contracts/examples/` hold no money.

The backend, the website and the skill hold no private key and cannot move funds. They are
described in [PERMISSIONS.md](PERMISSIONS.md#off-chain-services) and are not covered here.

## Not audited

No third party has audited these contracts. They are tested: unit, fuzz, invariant,
deploy-runbook and BSC fork tests. What was run and what it printed is in
[PROVEN.md](PROVEN.md). Tests can miss bugs.

## Trust assumptions

- **The Agent ID registry** (`0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` on BSC). Floatline
  reads `balanceOf` and `handleOf` from it and trusts its answers. It relies on the registry's
  rule of one Agent ID per account to tie credit to one party. If the registry gave two parties
  the same handle, or one party many handles, Floatline would not notice. The registry is read
  only when new risk is taken on; settlement, refunds, disputes, cancellations and withdrawals
  never read it, so a registry outage cannot lock funds.
- **USDT** (`0x55d398326f99059fF775485246999027B3197955` on BSC, 18 decimals). Both contracts
  check 18 decimals at deployment. They assume a plain ERC-20 that moves the exact amount asked.
  A token that charged a fee on transfer, or that stopped transfers to or from either contract,
  would break the accounting or lock funds.
- **The team's Safe.** It is the admin of both contracts. Its powers and their limits are listed
  in [PERMISSIONS.md](PERMISSIONS.md). In short:
  - The team funds the pool. Only Safe-approved team addresses can deposit.
  - The Safe approves which customers' jobs can draw advances. During the pilot the team
    supplies those customers.
  - The Safe decides disputed deliveries, under [DISPUTE-POLICY.md](DISPUTE-POLICY.md). Its
    choice is limited to the normal settlement or a full refund to the customer. This is not
    independent arbitration.
  - The Safe can pause new jobs and new advances, and set caps within bytecode ceilings. It
    cannot move escrow, change payouts, edit credit records, upgrade the contracts, or change the
    token or the registry.

## Known limits

- Repayment is not guaranteed. An operator can refund a job and keep the advance; the pool takes
  the loss and the write-off is recorded against the operator's Agent ID.
- An Agent ID is not collateral. Nothing is locked against it.
- The contracts cannot make an operator spend an advance on the job.
- A refund after the deadline, or a dispute the Safe resolves as a refund, writes off any open
  advance, whatever the reason the work failed.
- Bytecode ceilings: 100 USDT lifetime pool exposure (open advances plus everything ever
  written off), 10 USDT per advance, 20 USDT per job. Once 100 USDT has been lost, the pool can
  never advance again.
- Credit is earned at most once per operator-customer pair, and only on advances of at least
  1 USDT that the customer explicitly accepted. With few approved customers, few credits are
  possible.
- Validators can move `block.timestamp` by a few seconds. Deadlines, the 3-day review period
  and the 2-day admin and cap timelocks are long enough that this does not matter.
- Nothing is deployed yet. Addresses and the Safe's signers will be published in
  [PERMISSIONS.md](PERMISSIONS.md) at deployment.

## Static analysis

Slither 0.11.6 was run on `src/` (command and counts in [PROVEN.md](PROVEN.md#static-analysis)).
It reported 24 results and no High-impact ones. The contracts were not changed in response:
each result is explained below.

| Detector | Count | Why it stands |
| --- | --- | --- |
| timestamp | 13 | Job deadlines, the review period and the 2-day timelocks compare against `block.timestamp` by design. The windows are hours to days, so a few seconds of validator drift does not change an outcome. Two of the 13 (`capRaiseExecutableAt != 0`, `== 0`) only test whether a raise is queued. |
| incorrect-equality | 2 | `balance == 0` on the registry's `balanceOf` decides holder or not. The value is the registry's count of Agent IDs, not a token balance anyone can push to a chosen number, so a strict check is correct. |
| uninitialized-local | 2 | `balance` and `handle` in `_requireAgentId` are assigned in the `try` branch; the `catch` branch reverts. They are never read uninitialized. |
| unused-return | 2 | Tuple reads that skip fields they do not need: the operator address from `jobEconomics`, and principal and fee from `openAdvanceOf` in the refund path, which needs only `open`. |
| naming-convention | 2 | Leading underscores on the `setCaps` parameters. Style only. |
| cyclomatic-complexity | 1 | `FloatPool._quote` is the ordered list of underwriting checks. Its order is part of the spec, and `test/UnderwritingFuzz.t.sol` checks it against a reference model. |
| low-level-calls | 1 | `wireJobVault` reads `asset()` and `registry()` with `staticcall`, checks success and return length, and reverts `ConfigurationMismatch` on any mismatch. It runs once, from the Safe. A `staticcall` cannot change state. |
| missing-inheritance | 1 | `JobVault` matches `IJobVaultView`, the subset of views FloatPool reads, without inheriting it. The full-path and invariant tests run the two contracts together. |

forge's built-in lint also prints 24 warnings on `src/` during `forge build` (counts in
PROVEN.md). In brief:

- `unsafe-typecast` (9): `uint64(block.timestamp ...)`, which cannot overflow for billions of
  years.
- `missing-events-access-control` (5): the admin hand-over emits `AdminTransferred` and the
  depositor change emits `DepositorAllowed`; the lint does not match the event to the assignment.
- `block-timestamp` (3): see the timestamp row above.
- `reentrancy-events` (2): settlement emits its events after paying the pool. The pool is fixed
  at wiring and settlement runs under `nonReentrant`.
- `non-reentrant-not-first` (2): `onlyJobVault` runs before `nonReentrant` on the pool's repay
  and write-off. Both are only callable by the vault.
- `unused-return` (2) and `uninitialized-local` (1): the same cases as Slither's.

## Reporting a problem

Open a private security advisory on the GitHub repository (Security tab, "Report a
vulnerability"). If that is not available to you, open an issue that says a security problem
exists, without the details, and we will arrange a private channel. Please do not post an
exploit publicly before it is fixed.
