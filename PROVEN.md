# What was run

Rule: this file lists only commands that were actually run, with the exit code and the numbers
they printed. Nothing is estimated or rounded up. A failure is recorded as a failure. To check
any line, run the same command.

> **Being re-measured.** Every number below was measured on 30 November 2026 on an earlier,
> two-contract version of Floatline: JobVault plus a team-funded FloatPool, at commit
> `9d01320`. FloatPool has since been removed and JobVault is now the only contract, so these
> numbers are being re-measured for the single-contract JobVault and will be replaced here.
> Until then, read them as the historical record of that earlier build, not of the code in this
> repository. Each mention of FloatPool, the pool or its harness below belongs to that record.

## When and where

| | |
| --- | --- |
| Date | 30 November 2026, between 15:52 and 16:05 IST (UTC+5:30) |
| OS | Windows 11 Pro, version 10.0.26300.9974, commands run in Git Bash |
| Commit | `9d01320`, plus uncommitted changes: the files added with this record (the integration kit, `docs/`, this file, `SECURITY.md`), and other contributors' work in progress in `backend/`, `skills/` and `web/`. No file under `contracts/src` other than the new interface differed from the commit. |
| Foundry | forge 1.8.3 and anvil 1.8.3 (commit `cae51ad`) |
| Solidity | solc 0.8.26, optimizer on, 200 runs (`contracts/foundry.toml`) |
| Node | 24.19.0, npm 11.17.0 |
| viem | 2.55.11 (backend and `docs/examples`) |
| TypeScript | 5.9.3 (`docs/examples`) |
| Python | 3.12.10 |
| Slither | 0.11.6, installed with `pip install slither-analyzer` for this run |

## Contracts

All commands run in `contracts/`.

| Command | Exit | Result |
| --- | --- | --- |
| `forge clean && forge build --sizes` | 0 | 52 files compiled with solc 0.8.26. Sizes below. forge's built-in lint printed 28 warnings: 24 in `src/` (9 unsafe-typecast, 5 missing-events-access-control, 3 block-timestamp, 2 non-reentrant-not-first, 2 reentrancy-events, 2 unused-return, 1 uninitialized-local) and 4 in tests (environment-read-across-mutation). |
| `forge test` (no `BSC_RPC_URL`) | 0 | 12 suites. 127 passed, 0 failed, 4 skipped, 131 total. The 4 skipped are the BSC fork tests, which skip without an RPC. |
| `forge test --match-contract IntegrationTest` | 0 | 13 passed, 0 failed. These 13 are included in the 127 above. |
| `forge coverage --report summary --no-match-coverage "(test\|script\|examples)"` | 0 | 127 passed, 0 failed, 4 skipped. Coverage table below. `--ir-minimum` was not needed. |
| `BSC_RPC_URL=https://bsc-rpc.publicnode.com forge test --match-contract BscForkTest -vv` | 1 | **Failed in `setUp`.** The tests pin block 136034546 by default, and the public node refused the historical state: `HTTP error 403 ... "Archive requests require a personal token."` 0 passed, 1 failed (setUp). |
| `BSC_FORK_BLOCK=136598521 BSC_RPC_URL=https://bsc-rpc.publicnode.com forge test --match-contract BscForkTest -vv` | 0 | 4 passed, 0 failed, 0 skipped. Block 136598521 was the latest block (136598526, from `cast block-number`) minus 5, which the public node serves without an archive token. Real Agent ID registry `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` and real USDT `0x55d398326f99059fF775485246999027B3197955`, with the two default holder wallets in `test/BscFork.t.sol`. |

### Sizes from `forge build --sizes`

| Contract | Runtime size (B) | Runtime margin (B) | Initcode size (B) |
| --- | --- | --- | --- |
| FloatPool | 13,673 | 10,903 | 14,372 |
| JobVault | 14,563 | 10,013 | 15,200 |
| CreditGatedList (example) | 1,154 | 23,422 | 1,355 |

The table also listed the test-only contracts (FloatPoolHarness, MockRegistry, MockSafe,
MockUSDT, SixDecimalToken), which are never deployed.

### Fuzz and invariant settings

`contracts/foundry.toml` sets no fuzz or invariant options, so forge's defaults apply except
where a test sets its own:

- Fuzz tests (`test/UnderwritingFuzz.t.sol`, 4 tests): 256 runs each, as printed.
- Invariants (`test/Invariants.t.sol`): set inline to 64 runs and depth 100. Printed:
  `runs: 64, calls: 6400, reverts: 0`. All 10 invariants passed, plus the smoke test
  `test_handlerExercisesMoneyPaths`.

### Coverage of `src/`

From `forge coverage`. forge turns the optimizer off for coverage. Interface files hold no code
and do not appear.

| File | Lines | Statements | Branches | Functions |
| --- | --- | --- | --- | --- |
| src/AgentIdGate.sol | 85.19% (23/27) | 80.00% (20/25) | 61.54% (8/13) | 100.00% (3/3) |
| src/FloatPool.sol | 98.34% (237/241) | 92.67% (316/341) | 61.40% (35/57) | 100.00% (28/28) |
| src/JobVault.sol | 99.62% (261/262) | 91.19% (321/352) | 70.10% (68/97) | 100.00% (32/32) |
| Total | 98.30% (521/530) | 91.50% (657/718) | 66.47% (111/167) | 100.00% (63/63) |

## Static analysis

Run in `contracts/`. Slither builds the project itself with
`forge build --build-info --skip ./test/** ./script/** --force`.

| Command | Exit | Result |
| --- | --- | --- |
| `slither . --filter-paths "lib/\|test/\|script/\|examples/" --json <file>` | 127 | Completed. 15 contracts analyzed with 102 detectors, 24 results. By default Slither returns a non-zero exit code when it reports any finding. |
| the same with `--fail-none` | 0 | Completed. Same analysis; exit code not tied to findings. |

The 24 results, by detector (impact / confidence as Slither labels them):

| Detector | Impact / confidence | Count |
| --- | --- | --- |
| timestamp | Low / Medium | 13 |
| incorrect-equality | Medium / High | 2 |
| uninitialized-local | Medium / Medium | 2 |
| unused-return | Medium / Medium | 2 |
| naming-convention | Informational / High | 2 |
| cyclomatic-complexity | Informational / High | 1 |
| low-level-calls | Informational / High | 1 |
| missing-inheritance | Informational / High | 1 |

No High-impact results. What each one is and why it stands is in
[SECURITY.md](SECURITY.md#static-analysis).

## Integration examples

| Command | Exit | Result |
| --- | --- | --- |
| `cd docs/examples && npm install && npm run check` | 0 | `tsc --noEmit` passed, then `node check.ts` printed `read-credit.ts: all checks passed`. It deploys the real JobVault and FloatPool with a mock registry and mock USDT on anvil (port 8555), and reads a non-holder, a new holder, the holder after one accepted job (rate 55%, limit 2.3, headroom 2.3) and after one write-off (rate 40%, headroom 0.65, lost 1.65). |

## Backend

| Command | Exit | Result |
| --- | --- | --- |
| `cd backend && npm test` | 0 | `all 21 checks passed`. Runs on its own anvil (port 8560) and API (port 8561). It also drives the skill's helper CLI. Both `backend/` and `skills/` had other contributors' uncommitted changes at the time; the result is for the working tree as it stood. |

## Skill and website

Run on 30 November 2026 between 16:10 and 16:30 IST, after the records above, on the same machine
and toolchain. The working tree then also held the website's proof and verify pages and a change
to the backend's `/api/gate` (team wallets flagged), both committed with this record.

| Command | Exit | Result |
| --- | --- | --- |
| `cd backend && npm test` (again, with the `/api/gate` change) | 0 | `all 21 checks passed`. |
| `cd skills/floatline && npm test` | 0 | `all 31 checks passed`. Runs its own anvil on port 8559 with the real JobVault and FloatPool and drives the helper CLI end to end, including `resume` after a restart. |
| `cd web && npx tsc --noEmit -p .` | 0 | No errors. |
| `cd web && npx eslint .` | 0 | No errors or warnings. |
| `cd web && npm run build` | 0 | Static export of 14 routes, all prerendered as static content. |
