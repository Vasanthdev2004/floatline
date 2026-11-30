# What was run

Rule: this file lists only commands that were actually run, with the exit code and the numbers
they printed. Nothing is estimated or rounded up. A failure is recorded as a failure. To check
any line, run the same command.

## When and where

| | |
| --- | --- |
| Date | 30 November 2026, between 19:18 and 19:45 IST (UTC+5:30) |
| OS | Windows 11 Pro, version 10.0.26300.9974, commands run in Git Bash |
| Commit | `69fc14c`, with a clean working tree. This file was committed after the runs; no code changed with it. Floatline is one contract, `JobVault`. |
| Foundry | forge 1.8.3 and anvil 1.8.3 (commit `cae51ad`) |
| Solidity | solc 0.8.26, optimizer on, 200 runs (`contracts/foundry.toml`) |
| Node | 24.19.0, npm 11.17.0 |
| viem | 2.55.11 (backend and `docs/examples`) |
| TypeScript | 5.9.3 (`docs/examples`) |
| Python | 3.12.10 |
| Slither | 0.11.6 |

## Contracts

All commands run in `contracts/`.

| Command | Exit | Result |
| --- | --- | --- |
| `forge clean && forge build --sizes` | 0 | 53 files compiled with solc 0.8.26. Sizes below. forge's built-in lint printed 18 warnings: 10 in `src/` (6 unsafe-typecast, 2 missing-events-access-control, 1 block-timestamp, 1 uninitialized-local) and 8 in tests (environment-read-across-mutation). |
| `forge test` (no `BSC_RPC_URL`) | 0 | `Ran 14 test suites ...: 180 tests passed, 0 failed, 4 skipped (184 total tests)`. The 4 skipped are the BSC fork tests, which skip without an RPC. Per suite below. |
| `forge coverage --report summary --no-match-coverage "(test\|script\|examples)"` | 0 | 180 passed, 0 failed, 4 skipped. Coverage table below. `--ir-minimum` was not needed. |
| `BSC_RPC_URL=https://bsc-rpc.publicnode.com forge test --match-contract BscForkTest -vv` | 0 | `Suite result: ok. 4 passed; 0 failed; 0 skipped`. With no `BSC_FORK_BLOCK` the suite forks the latest block; `cast block-number` on the same node read 136625534 just before the run and 136625546 just after. Real Agent ID registry `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` and real USDT `0x55d398326f99059fF775485246999027B3197955`, with the two default holder wallets in `test/BscFork.t.sol`. |

### Per suite, from `forge test`

| Suite | Passed | Failed | Skipped |
| --- | --- | --- | --- |
| `test/Admin.t.sol` | 11 | 0 | 0 |
| `test/BscFork.t.sol` (no RPC) | 0 | 0 | 4 |
| `test/Credit.t.sol` | 15 | 0 | 0 |
| `test/DeployScript.t.sol` | 3 | 0 | 0 |
| `test/Exits.t.sol` | 12 | 0 | 0 |
| `test/FullPath.t.sol` | 7 | 0 | 0 |
| `test/Identity.t.sol` | 24 | 0 | 0 |
| `test/Integration.t.sol` | 15 | 0 | 0 |
| `test/Invariants.t.sol` | 2 | 0 | 0 |
| `test/Losses.t.sol` | 9 | 0 | 0 |
| `test/Negotiation.t.sol` | 33 | 0 | 0 |
| `test/PostedJobs.t.sol` | 24 | 0 | 0 |
| `test/Smoke.t.sol` | 19 | 0 | 0 |
| `test/UnderwritingFuzz.t.sol` | 6 | 0 | 0 |

### Sizes from `forge build --sizes`

| Contract | Runtime size (B) | Runtime margin (B) | Initcode size (B) |
| --- | --- | --- | --- |
| JobVault | 20,149 | 4,427 | 20,785 |
| CreditGatedList (example) | 1,142 | 23,434 | 1,343 |

The table also listed the test-only contracts (JobVaultHarness, MockRegistry, MockSafe,
MockUSDT, SixDecimalToken), which are never deployed.

### Fuzz and invariant settings

`contracts/foundry.toml` sets no fuzz or invariant options, so forge's defaults apply except
where a test sets its own:

- Fuzz tests (`test/UnderwritingFuzz.t.sol`, 5 of its 6 tests): 256 runs each, as printed. The
  sixth is a fixed check of the reference model.
- Invariants (`test/Invariants.t.sol`): set inline to 64 runs and depth 100. Printed:
  `InvariantsTest invariants (runs: 64, calls: 6400, reverts: 0)`. All 16 invariants passed,
  plus the fixed-sequence test `test_handlerExercisesMoneyPaths`.

### Coverage of `src/`

From `forge coverage`. forge turns the optimizer off for coverage. Interface files hold no code
and do not appear.

| File | Lines | Statements | Branches | Functions |
| --- | --- | --- | --- | --- |
| src/AgentIdGate.sol | 85.19% (23/27) | 80.00% (20/25) | 61.54% (8/13) | 100.00% (3/3) |
| src/JobVault.sol | 100.00% (403/403) | 96.71% (529/547) | 87.50% (126/144) | 100.00% (41/41) |
| Total | 99.07% (426/430) | 95.98% (549/572) | 85.35% (134/157) | 100.00% (44/44) |

## Static analysis

Run in `contracts/`. Slither builds the project itself, skipping tests and scripts, so run
`forge build` again afterwards before anything that needs the test artifacts.

| Command | Exit | Result |
| --- | --- | --- |
| `slither . --filter-paths "lib/\|test/\|script/\|examples/" --json <file>` | 127 | Completed. `analyzed (12 contracts with 102 detectors), 17 result(s) found`. By default Slither returns a non-zero exit code when it reports any finding. |
| the same with `--fail-none` | 0 | Completed. Same analysis; exit code not tied to findings. |

The 17 results, by detector (impact / confidence as Slither labels them):

| Detector | Impact / confidence | Count |
| --- | --- | --- |
| timestamp | Low / Medium | 12 |
| incorrect-equality | Medium / High | 2 |
| uninitialized-local | Medium / Medium | 2 |
| cyclomatic-complexity | Informational / High | 1 |

No High-impact results. What each one is and why it stands is in
[SECURITY.md](SECURITY.md#static-analysis).

## Integration examples

| Command | Exit | Result |
| --- | --- | --- |
| `cd docs/examples && npm ci && npm run check` | 0 | `tsc --noEmit` passed, then `node check.ts` printed `read-credit.ts: all checks passed`. It deploys JobVault with a mock registry and mock USDT on anvil (port 8555), and reads a non-holder; a new holder (rate 50%, limit 1.8); the holder after one accepted job (rate 55%, limit 2.3, headroom 2.3); after a 1.65 write-off (rate 40%, headroom 0.65, lost 1.65); and a second holder after a 0.60 write-off, below the 1 USDT penalty line (rate 50%, limit 1.8, headroom 1.2, lost 0.6). |

## Backend

All in `backend/`, after `npm ci`, with no `BSC_RPC_URL` set in the shell.

| Command | Exit | Result |
| --- | --- | --- |
| `npm test` | 0 | `all 29 checks passed`. Runs on its own anvil (port 8560) and API (port 8561). It also drives the skill's helper CLI. |
| `node test/apply-deployment.mjs` | 0 | `13 checks passed`. No chain and no network: it reads the recorded broadcast `test/fixtures/deploy-broadcast-56.json`. |
| `npm run check:batches` | 0 | `48 of 48 expectations met.` Local anvil on port 8575 with mock USDT and a mock registry: the two Safe transaction files, their order, tampered files, refused inputs and every `check:deployment` stage. |
| `npm run rehearse:fork` | 0 | `68 of 68 checks PASS. Rehearsal PASS.` anvil forked BSC at block 136625758 (head 136625763 minus 5) from `https://bsc-rpc.publicnode.com`: deploy with the unmodified `Deploy.s.sol`, the two Safe transactions from their files, one posted job between two real Agent ID holders (ask, decline with a suggestion, ask again, release, start, deliver, accept, credit 5000 to 5500 bps), then the API indexing the fork. It printed `BSC was only read: 137 requests passed to https://bsc-rpc.publicnode.com, 31 hash lookups answered by the relay, 0 sends or signatures refused.` |

## Skill and website

| Command | Exit | Result |
| --- | --- | --- |
| `cd skills/floatline && npm ci && npm test` | 0 | `all 59 checks passed`. Runs its own anvil on port 8559 with JobVault and drives the helper CLI end to end, including `resume` after each step. It printed that note publishing (`POST /api/documents`) is not covered there, because it does not run the backend; the backend's `npm run rehearse:fork` covers it. |
| `cd web && npm ci && npm run build` | 0 | Next.js 16.4.6. 15 static pages generated: 14 routes plus `/_not-found`, all prerendered as static content. The routes are still the two-contract ones (`/pool`, not `/rules`); see the note in [README.md](README.md#the-website). |
| `cd web && npx tsc --noEmit -p .` before the first build | 2 | `src/lib/share-image.ts(1,21): error TS2307: Cannot find module '../../public/share.jpg'`. The image type declarations come from `next-env.d.ts`, which `next build` writes. |
| `cd web && npx tsc --noEmit -p .` after the build | 0 | No errors. |
| `cd web && npx eslint .` | 0 | No errors or warnings. |
