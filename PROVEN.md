# What was run

Rule: this file lists only commands that were actually run, with the exit code and the numbers
they printed. Nothing is estimated or rounded up. A failure is recorded as a failure. To check
any line, run the same command.

## When and where

| | |
| --- | --- |
| Date | 30 November 2026. The integration runs: between 22:31 and 23:08 IST (UTC+5:30). The long fuzz and invariant runs: logs written between 21:12 and 21:24 IST, by a separate verification pass (below). |
| OS | Windows 11 Pro, version 10.0.26300.9974, commands run in Git Bash |
| Code | JobVault with the round 2 changes (the idle-claim refund, `withdrawAsk`, no ruling by a Safe that is a party), plus the backend, website, skill and docs that follow them. The integration runs used the commit that adds this file. The long fuzz and invariant runs used `ef8f3a1`; `git diff ef8f3a1` on `contracts/` is empty for this commit, so they ran on the same contract and tests. Floatline is one contract, `JobVault`. |
| Foundry | forge 1.8.3 and anvil 1.8.3 (commit `cae51ad`) |
| Solidity | solc 0.8.26, optimizer on, 200 runs (`contracts/foundry.toml`) |
| Node | 24.19.0, npm 11.17.0 |
| viem | 2.55.11 (backend and `docs/examples`) |
| TypeScript | 5.9.3 (`docs/examples`) |
| Python | 3.12.10 |
| Slither | 0.11.6 |
| Dependencies | `node_modules` for the backend, the skill, the website and `docs/examples`, and `contracts/lib`, were copied from another checkout of the same lockfiles and submodules instead of `npm ci` and `git submodule update`. |

## Contracts

All commands run in `contracts/`.

| Command | Exit | Result |
| --- | --- | --- |
| `forge build --sizes` | 0 | Sizes below. |
| `forge build --force` | 0 | `Compiling 54 files with Solc 0.8.26`, `Compiler run successful!`. forge's built-in lint printed 24 warnings: 11 in `src/` (7 unsafe-typecast, 2 missing-events-access-control, 1 block-timestamp, 1 uninitialized-local) and 13 in tests (environment-read-across-mutation). Each `src/` warning is explained in [SECURITY.md](SECURITY.md#static-analysis). |
| `forge test` (no `BSC_RPC_URL`) | 0 | `Ran 16 test suites in 63.84s (129.66s CPU time): 208 tests passed, 0 failed, 4 skipped (212 total tests)`. The 4 skipped are the BSC fork tests, which skip without an RPC. Per suite below. |
| `forge coverage --report summary --no-match-coverage "(test\|script\|examples)"` | 0 | `Ran 16 test suites in 179.90s (361.70s CPU time): 208 tests passed, 0 failed, 4 skipped (212 total tests)`. Coverage table below. `--ir-minimum` was not needed. |
| `BSC_RPC_URL=https://bsc-rpc.publicnode.com forge test --match-contract BscForkTest -vv` | 0 | `Suite result: ok. 4 passed; 0 failed; 0 skipped`: `test_fork_fullJob_releaseThenSettle_creditRises`, `test_fork_nonHolder_cannotCreateJob`, `test_fork_realRegistryAndToken` and `test_fork_refundAfterRelease_writeOffOnAgentId`. With no `BSC_FORK_BLOCK` the suite forks the latest block. Real Agent ID registry `0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F` and real USDT `0x55d398326f99059fF775485246999027B3197955`, with the two default holder wallets in `test/BscFork.t.sol`. |

### Per suite, from `forge test`

| Suite | Passed | Failed | Skipped |
| --- | --- | --- | --- |
| `test/Admin.t.sol` | 11 | 0 | 0 |
| `test/BscFork.t.sol` (no RPC) | 0 | 0 | 4 |
| `test/Credit.t.sol` | 15 | 0 | 0 |
| `test/DeployScript.t.sol` | 3 | 0 | 0 |
| `test/Exits.t.sol` | 12 | 0 | 0 |
| `test/Freeze.t.sol` | 26 | 0 | 0 |
| `test/FullPath.t.sol` | 7 | 0 | 0 |
| `test/Identity.t.sol` | 24 | 0 | 0 |
| `test/Integration.t.sol` | 15 | 0 | 0 |
| `test/Invariants.t.sol`, `InvariantsTest` | 2 | 0 | 0 |
| `test/Invariants.t.sol`, `InvariantsWideCapTest` | 2 | 0 | 0 |
| `test/Losses.t.sol` | 9 | 0 | 0 |
| `test/Negotiation.t.sol` | 33 | 0 | 0 |
| `test/PostedJobs.t.sol` | 24 | 0 | 0 |
| `test/Smoke.t.sol` | 19 | 0 | 0 |
| `test/UnderwritingFuzz.t.sol` | 6 | 0 | 0 |

Each invariant suite counts as 2 tests: one entry for its 18 `invariant_*` functions, run
together, and the fixed-sequence test `test_handlerExercisesMoneyPaths`.
`InvariantsWideCapTest` runs the same 18 invariants with a wider job cap.

### Sizes from `forge build --sizes`

| Contract | Runtime size (B) | Runtime margin (B) | Initcode size (B) |
| --- | --- | --- | --- |
| JobVault | 21,001 | 3,575 | 21,637 |
| CreditGatedList (example) | 1,142 | 23,434 | 1,343 |

The table also listed the test-only contracts (JobVaultHarness at 21,344 B, MockRegistry,
MockSafe, MockUSDT, SixDecimalToken), which are never deployed.

### Fuzz and invariant runs

`contracts/foundry.toml` sets no fuzz or invariant options, so forge's defaults apply except
where a test sets its own.

In the plain `forge test` above:

- The 6 fuzz tests ran 256 runs each, as printed: `test_A15_fuzz_graceBoundary` in
  `test/Freeze.t.sol`, and `testFuzz_headroom_matchesReference`,
  `testFuzz_rateAndLimit_matchReference`, `testFuzz_refund_customerGetsPriceMinusReleased`,
  `testFuzz_release_matchesCapReference` and `testFuzz_release_neverExceedsCap` in
  `test/UnderwritingFuzz.t.sol`. The sixth test in that file is a fixed check of the reference
  model.
- Both invariant suites are set inline to 64 runs and depth 100. Printed:
  `InvariantsTest invariants (runs: 64, calls: 6400, reverts: 0)` and
  `InvariantsWideCapTest invariants (runs: 64, calls: 6400, reverts: 0)`.

The verification pass ran longer campaigns on `ef8f3a1` (same contract and tests):

| Command | Exit | Result |
| --- | --- | --- |
| `forge test --fuzz-runs 20000 --no-match-contract Invariants` | 0 | `Ran 14 test suites in 13.96s (125.14s CPU time): 204 tests passed, 0 failed, 4 skipped (208 total tests)`. Each of the 6 fuzz tests printed `runs: 20000`. |
| `forge test --match-contract '^InvariantsTest$' --fuzz-seed <seed>`, seeds 101, 102, 103 and 104, with the inline config raised for the run to 250 runs and depth 200 | 0 each | Each printed `InvariantsTest invariants (runs: 250, calls: 50000, reverts: 0)` and `Suite result: ok. 2 passed; 0 failed; 0 skipped`, finishing in 925.82 s to 947.94 s. In all: 1,000 runs and 200,000 calls. |
| `forge test --match-contract '^InvariantsWideCapTest$' --fuzz-seed <seed>`, seeds 201, 202, 203 and 204, same raised config | 0 each | Each printed `InvariantsWideCapTest invariants (runs: 250, calls: 50000, reverts: 0)` and `Suite result: ok. 2 passed; 0 failed; 0 skipped`, finishing in 927.87 s to 972.43 s. In all: 1,000 runs and 200,000 calls. |

All 18 invariants and `test_handlerExercisesMoneyPaths` passed in every one of the 8 runs. The
handler reached the round 2 moves: with seed 101 it called `idleClaim` 1,627 times, `withdraw`
1,695 times and `partyRuling` 1,767 times. The inline config was put back to 64 runs and depth
100 afterwards; it is what is committed.

### Coverage of `src/`

From `forge coverage`. forge turns the optimizer off for coverage. Interface files hold no code
and do not appear.

| File | Lines | Statements | Branches | Functions |
| --- | --- | --- | --- | --- |
| src/AgentIdGate.sol | 85.19% (23/27) | 88.00% (22/25) | 76.92% (10/13) | 100.00% (3/3) |
| src/JobVault.sol | 100.00% (419/419) | 96.91% (564/582) | 88.00% (132/150) | 100.00% (42/42) |
| Total | 99.10% (442/446) | 96.54% (586/607) | 87.12% (142/163) | 100.00% (45/45) |

## Static analysis

Run in `contracts/`. Slither builds the project itself, skipping tests and scripts, so run
`forge build` again afterwards before anything that needs the test artifacts.

| Command | Exit | Result |
| --- | --- | --- |
| `slither . --filter-paths "lib/\|test/\|script/\|examples/" --fail-none --json <file>` (forge on `PATH`) | 0 | Completed. `analyzed (12 contracts with 102 detectors), 17 result(s) found`. Without `--fail-none`, Slither exits non-zero whenever it reports a finding; that variant was not run this time. |

The verification pass ran the same command on `ef8f3a1` and got the same 17 results.

The 17 results, by detector (impact / confidence as Slither labels them), counted from the JSON:

| Detector | Impact / confidence | Count |
| --- | --- | --- |
| timestamp | Low / Medium | 12 |
| incorrect-equality | Medium / High | 2 |
| uninitialized-local | Medium / Medium | 2 |
| cyclomatic-complexity | Informational / High | 1 |

No High-impact results. The one new result since the previous run is inside the existing
`refund` timestamp result: the idle-claim grace comparison. What each one is and why it stands
is in [SECURITY.md](SECURITY.md#static-analysis).

## Integration examples

| Command | Exit | Result |
| --- | --- | --- |
| `cd docs/examples && ANVIL_PORT=8555 npm run check` | 0 | `tsc --noEmit` passed, then `node check.ts` printed `read-credit.ts: all checks passed`. It deploys JobVault with a mock registry and mock USDT on anvil and reads Agent ID records through the example in `docs/INTEGRATE.md`. |

## Backend

All in `backend/`, with no `BSC_RPC_URL` set in the shell.

| Command | Exit | Result |
| --- | --- | --- |
| `npm test` | 0 | `all 41 checks passed`. Runs on its own anvil (port 8560) and API (port 8561). It also drives the skill's helper CLI. Checks 32 to 36 and 41 cover the round 2 moves: a withdrawn ask and its status, asking again after a withdrawal, the idle-claim refund before and after the hour by the chain clock, refund reasons (operator, idle claim, also through a wallet contract, timeout by the Safe, ruling), dropped claims, the gate ignoring withdrawals and refunds, and a reorg that removes a withdrawal. |
| `node test/apply-deployment.mjs` | 0 | `13 checks passed`. No chain and no network: it reads the recorded broadcast `test/fixtures/deploy-broadcast-56.json`. |
| `npm run check:batches` | 0 | `48 of 48 expectations met.` Local anvil on port 8575 with mock USDT and a mock registry: the two Safe transaction files, their order, tampered files, refused inputs and every `check:deployment` stage. |
| `npm run rehearse:fork` | 0 | `68 of 68 checks PASS. Rehearsal PASS.` anvil forked BSC at block 136651224 (head 136651229 minus 5) from `https://bsc-rpc.publicnode.com`, on ports 8570 and 8571: deploy with the unmodified `Deploy.s.sol`, the two Safe transactions from their files, one posted job between two real Agent ID holders (ask, decline with a suggestion, ask again, release, start, deliver, accept, credit 5000 to 5500 bps), then the API indexing the fork. It printed `BSC was only read: 137 requests passed to https://bsc-rpc.publicnode.com, 31 hash lookups answered by the relay, 0 sends or signatures refused.` |

## Skill and website

| Command | Exit | Result |
| --- | --- | --- |
| `cd skills/floatline && npm test` | 0 | `all 81 checks passed`. Runs its own anvil on port 8559 with JobVault and drives the helper CLI end to end, including `resume` after each step. Checks 69 to 81 cover `calldata withdrawAsk` (refusals, a sent withdrawal, asking again up to the third ask, a withdrawal after the deadline), the short-deadline advice when posting, and the idle-claim refund at claim plus 3,599 s (refused, 1 s left), at exactly plus 3,600 s (sent, the full price back, nothing written off), after `startWork` and after a release (both refused, and JobVault refuses them too). It printed that note publishing (`POST /api/documents`) is not covered there, because it does not run the backend; the backend's `npm run rehearse:fork` covers it. |
| `cd web && npx tsc --noEmit` before the first build | 2 | `src/lib/share-image.ts(1,21): error TS2307: Cannot find module '../../public/share-early.jpg' or its corresponding type declarations.` The image type declarations come from `next-env.d.ts`, which `next build` writes. |
| `cd web && npm run build` | 0 | Next.js 16.4.6. `✓ Generating static pages using 17 workers (16/16)`. The route table lists `/`, `/_not-found`, `/credit`, `/job`, `/jobs`, `/join`, `/pool`, `/privacy`, `/proof`, `/report`, `/reports`, `/rules`, `/terms`, `/verify` and `/work`, all prerendered as static content. `/pool` is a fallback page; `web/vercel.json` redirects `/pool` and `/pool/` to `/rules/`. Run again after the website fixes below, with the same result. |
| `cd web && npx tsc --noEmit` after the build | 0 | No errors. Run again after the website fixes below: no errors. |
| `cd web && npx eslint .` | 0 | No errors or warnings, before and after the website fixes below. |

### The website against the local demo

The demo ran with `ANVIL_PORT=8646 PORT=8798 node scripts/dev-chain.mjs` in `backend/`. It
printed `24 jobs: 8 settled, 3 refunded (one an idle claim the customer took back), 2 cancelled
(one a withdrawn posted job), and 11 live.` and `15 asks for an early release: 8 released (in
full, in part, after a suggestion), 2 declined`. The site ran with
`NEXT_PUBLIC_API_URL=http://localhost:8798 npx next dev -p 3021` in `web/`.

A headless Chrome (playwright-core) loaded 21 pages, each at 1440 and 390 px wide in the dark
theme, 42 full-page screenshots in all: home, work, jobs, rules, credit (ledgerfox.ai), proof,
verify, join, reports, and 12 job pages: an ask withdrawn and asked again, an idle claim
refunded, a claim inside its first hour, an idle claim the customer can refund now, an open
ask, an ask lapsed at the deadline, an ask lapsed at delivery, a release written off, a settled
job, a refund by ruling, a dispute and an unclaimed posted job. On every page the script found
no horizontal overflow (`scrollWidth - clientWidth` = 0), no console error and no page error.
The only other browser messages were motion's notice about the test browser's own
reduced-motion setting and document requests the page cancelled itself (`net::ERR_ABORTED`) on
the dev server.

The run found three labels cut off with an ellipsis, all fixed and checked again: the job
track's step note hid the refund reason at 390 px (`30 Nov, 14:32 · idle claim`), the home
page's pause drawing hid `withdrawAsk(…)` at 1440 px, and the credit page's "Terms now" labels
were cut at 390 px. After the fixes the only text still cut with an ellipsis is command lines
with a copy button and one compact status line in the jobs table at 390 px.

The "Check it yourself" page (`/verify`) showed the previous run's numbers (180 of 184 contract
tests, 99.07% line coverage). It now shows this run's: 208 of 212 passed and 99.10% (442 of 446
lines; JobVault.sol 419 of 419). Its screenshots were taken again after the change.
