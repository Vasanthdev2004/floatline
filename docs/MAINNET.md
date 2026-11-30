# Mainnet launch runbook

Everything that happens on deploy day, in order, for BSC mainnet (chain 56). The README keeps the
short version; this is the one to follow.

Every step says:

- **Who.** *Owner only*: it needs a private key, a Safe signature, money, or an account (Safe,
  hosting, Vercel, GitHub). *The assistant can prepare it*: it needs no key, so an AI assistant or
  a teammate can run it or get it ready, and the owner reviews the result.
- **Command.** Exactly what to run.
- **Check.** The exact command that proves the step worked, and what it must show.
- **If the check fails.** What to do instead of carrying on.

Read the [stop rules](#stop-rules) before starting. They are short and they are the ones that
cannot be undone.

## Before you start

Tools: [Foundry](https://getfoundry.sh) (`forge`, `cast`, `anvil`), Node 22.5 or newer, git, and
Docker where the backend will run. On Windows use Git Bash. Commands run from the repository root
unless they start with `cd`.

Secrets go in the shell, never in a file in the repository. `read -rs` sets a variable without
echoing it or writing it to the shell history:

```
read -rs BSC_RPC_URL && export BSC_RPC_URL                # a keyed BSC RPC endpoint
read -rs ETHERSCAN_API_KEY && export ETHERSCAN_API_KEY    # an etherscan.io API key (API V2)
```

`BSC_RPC_URL` should be a provider endpoint with a key, not a public node. Public BSC nodes drop
event logs after a few hours, some refuse state older than about a minute, and several steps
below read both.

One Etherscan API V2 key covers BscScan: `contracts/foundry.toml` sends it to
`https://api.etherscan.io/v2/api?chainid=56`. Etherscan says verification stays available to free
keys on every chain, while most other BSC API calls need a paid plan. If `--verify` answers with a
plan or tier error, use the manual upload in step 5, which needs no key.

Fixed addresses, used throughout:

```
export USDT=0x55d398326f99059fF775485246999027B3197955       # BSC USDT, 18 decimals
export REGISTRY=0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F   # Agent ID registry
```

USDT on BSC has 18 decimals, so 60 USDT is `60000000000000000000` on chain.

## Stop rules

1. **Never redeploy once anyone outside the team has interacted.** The 30-holder count and every
   Agent ID's credit history belong to these two contract addresses. A new pair starts from zero
   and the old history does not carry over. Before outside holders arrive a redeploy is possible
   (`apply:deployment --replace`), never after. `npm run gate` in `backend/` lists who has
   interacted, with team wallets flagged.
2. **Never an EOA as admin.** `FLOATLINE_SAFE` must be the team's Safe. `Deploy.s.sol` refuses an
   address with no code and `apply:deployment` refuses an admin with no code, but any other
   contract would pass both, so step 1's owner and threshold check is the real test. Never start
   `transferAdmin` to a plain wallet either.
3. **Exact approvals only.** The Safe approves exactly the seed and the deposit spends all of it,
   so the allowance is back to 0 afterwards. Never sign an approval for
   `115792089237316195423570985008687907853269984665640564039457584007913129639935` (the maximum)
   or any amount above what the next call spends. The same holds for every holder: the skill's
   `approve` is always the exact job price.
4. **The 2-day timelocks.** Plan around them; they cannot be shortened.
   - Admin handoff, on each contract separately: `transferAdmin(newAdmin)` starts a wait of
     `ADMIN_TRANSFER_DELAY = 2 days`, then the new admin calls `acceptAdmin()`. The current admin
     cancels with `transferAdmin(<current admin>)`. Moving to a new Safe therefore takes two days
     and two transactions per contract.
   - Cap raises, on `FloatPool`: `setCaps` with either cap higher than now queues the raise for
     `CAP_RAISE_DELAY = 2 days`; then `executeCapsRaise()` applies it and `cancelCapsRaise()`
     drops it. Lowering applies at once and cancels a queued raise. Raising one cap while lowering
     the other reverts. The very first `setCaps` (batch A) applies at once, so choose those values
     with care: anything higher later costs two days.
   - Not timelocked: `JobVault.setMaxJobPayment` (2 to 20 USDT), pausing, approving or removing a
     customer, approving a depositor.
5. **Stop at the first failed check.** Do not sign the next batch and do not announce anything.
   The brake is pausing: from the Safe, `JobVault.setPaused(true)` stops new jobs and
   `FloatPool.setPaused(true)` stops deposits and advances. Settling, refunding, disputing,
   cancelling and pool withdrawals all stay open while paused.
6. **Never re-run the deploy command to retry it.** Add `--resume` instead. Without it, forge
   deploys a second pair.
7. **No secrets in files.** No private key, keyed RPC URL or API key goes into the repository,
   a committed `.env`, or a Docker image.

## Optional: rehearse on a local fork

**Who:** the assistant can run it. Nothing leaves the machine: the deployer and the Safe are
impersonated on a local copy of BSC.

```
anvil --port 8576 --fork-url "$BSC_RPC_URL" --auto-impersonate
# in a second shell, once the Safe exists (step 1) and DEPLOYER is known (step 2):
cast rpc anvil_setBalance "$DEPLOYER" 0x8AC7230489E80000 --rpc-url http://127.0.0.1:8576   # 10 BNB, fork only
cd contracts
forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8576 \
  --unlocked --sender "$DEPLOYER" --broadcast --slow
cd ..
cp skills/floatline/config.json /tmp/floatline-rehearsal-config.json
cd backend
BSC_RPC_URL=http://127.0.0.1:8576 npm run apply:deployment -- \
  --broadcast ../contracts/broadcast/Deploy.s.sol/56/run-latest.json \
  --config /tmp/floatline-rehearsal-config.json --out /tmp/floatline-rehearsal-manifest.json
```

When `BSC_RPC_URL` is a local test node, `apply:deployment` refuses to run without `--config` and
`--out`, so a rehearsal can never write the real files. The batches can be rehearsed the same way
with `cast send --unlocked --from "$FLOATLINE_SAFE" --rpc-url http://127.0.0.1:8576 <contract>
"<function>" <args>` for each call in step 7's list.

**Check:** both commands end without an error, and the manifest in `/tmp` shows `"safe"` equal to
`$FLOATLINE_SAFE`.

**If the check fails:** `Archive requests require a personal token` means the fork's upstream is
a public node that has already dropped the fork block's state: use the keyed RPC, restart anvil
and run again straight away. Anything else is a real problem: fix it before step 3. The real
deploy overwrites `run-latest.json`, and `apply:deployment` refuses this fork file against the
real chain, so the rehearsal cannot leak into the real records.

## 1. Create the Safe

**Who:** owner only.

**Command.** At [app.safe.global](https://app.safe.global), pick BSC (the Safe app lists it as
"BNB Smart Chain"), then *Create account*.

- Owners: three wallets held by three different people, ideally hardware wallets, none of them on
  the machine that holds the deployer key.
- Threshold: 2 of 3. A 1-of-2 Safe works, but then either key alone can pause, approve customers
  and resolve disputes; if that is the setup, say so plainly in `PERMISSIONS.md`.

Then, in the shell:

```
export FLOATLINE_SAFE=0x...      # the new Safe's address
```

**Check:**

```
cast chain-id --rpc-url "$BSC_RPC_URL"                                           # 56
cast code "$FLOATLINE_SAFE" --rpc-url "$BSC_RPC_URL" | head -c 12; echo          # not 0x
cast call "$FLOATLINE_SAFE" "getOwners()(address[])" --rpc-url "$BSC_RPC_URL"   # exactly the intended owners
cast call "$FLOATLINE_SAFE" "getThreshold()(uint256)" --rpc-url "$BSC_RPC_URL"  # 2
cast call "$FLOATLINE_SAFE" "VERSION()(string)" --rpc-url "$BSC_RPC_URL"        # the Safe version
```

**If the check fails:** `0x` code means there is no Safe at that address on BSC: it was created
on another network or its creation has not confirmed. Find it in the Safe app on BSC. Wrong owners
or threshold: create a new Safe. Nothing points at the wrong one yet, so it costs only gas. Never
deploy with a Safe that fails this check.

**Disclose it.** In `PERMISSIONS.md`, replace the "To fill in at deployment" note with the Safe
address, the number of owners, the threshold and who holds the keys (roles, not names, if
preferred). The assistant can prepare the text; the owner supplies the facts. It is committed
in step 13.

## 2. Deployer key and funding

**Who:** owner only for the key and the money; the assistant can run the checks.

**Command.** Use a fresh key that has never been used for anything else. It only pays gas: both
contracts take the Safe as admin, so the deployer has no powers once the deploy is done.

```
cast wallet import floatline-deployer --interactive
export DEPLOYER=$(cast wallet address --account floatline-deployer)
```

`--interactive` asks for the private key and a password without echoing them, and stores an
encrypted keystore in `~/.foundry/keystores/`. `cast wallet address` asks for the password.

Send it BNB for gas: at least ten times the "Estimated amount required" the dry run prints in step
3. The rehearsal estimated about 8.3 million gas, 0.0004 BNB at 0.05 gwei, so 0.01 BNB leaves a
wide margin.

**Check:**

```
cast balance "$DEPLOYER" --ether --rpc-url "$BSC_RPC_URL"    # the BNB you sent
cast nonce "$DEPLOYER" --rpc-url "$BSC_RPC_URL"              # 0 for a fresh key
N=$(cast nonce "$DEPLOYER" --rpc-url "$BSC_RPC_URL")
cast compute-address "$DEPLOYER" --nonce "$N"                # where JobVault will be
cast compute-address "$DEPLOYER" --nonce $((N + 1))          # where FloatPool will be
```

Send nothing else from the deployer until step 4, or these two addresses move.

**If the check fails:** `keystore already exists` means the name is taken: `cast wallet list`
shows it; use it if it is the right key, or pick another name. A zero balance means the funding
transaction has not confirmed: look it up on BscScan.

## 3. Dry run

**Who:** the assistant can run it. `--sender` without `--account` simulates, so no key or
password is involved and nothing is sent.

**Command:**

```
git status --short                    # must print nothing: deploy from a committed tree
git submodule update --init --recursive
cd contracts
forge build
forge test
forge script script/Deploy.s.sol --rpc-url "$BSC_RPC_URL" --sender "$DEPLOYER"
```

**Check.** `forge test` passes (the fork tests are skipped without `BSC_RPC_URL`; set it to run
them too). The script's logs show:

```
chain           56
asset (USDT)    0x55d398326f99059fF775485246999027B3197955
registry        0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F
JobVault        <the first address from step 2>
FloatPool       <the second address from step 2>
admin (Safe)    <$FLOATLINE_SAFE>
vault paused    true
pool paused     true
```

and it ends with `SIMULATION COMPLETE`, after an "Estimated amount required" well below the
deployer's balance.

**If the check fails:**

- `Deploy: not BSC mainnet (chain 56)`: `BSC_RPC_URL` points at another chain.
- `Deploy: FLOATLINE_SAFE must be set` or `has no code`: back to step 1.
- `RegistryUnavailable` or `InvalidAssetDecimals`: the RPC is not answering for the real registry
  or USDT. Use another endpoint; never change the addresses.
- A failing test, or a dirty `git status`: stop. Commit or discard first; the manifest records
  the commit, and it must reproduce the deployed code.

## 4. Deploy

**Who:** owner only. It signs with the deployer key.

**Command.** First make sure the verification key is there. With `--verify` and no key, forge
still deploys both contracts and only then fails at verification:

```
test -n "$ETHERSCAN_API_KEY" && echo "key set" || echo "NO KEY: drop --verify and use step 5"
cd contracts
forge script script/Deploy.s.sol --rpc-url "$BSC_RPC_URL" \
  --account floatline-deployer --sender "$DEPLOYER" \
  --broadcast --slow --verify
```

It asks for the keystore password. `--slow` waits for each transaction to confirm before sending
the next.

**Check.** The output contains `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.`, then (with `--verify`)
two successful verifications. Then:

```
B=broadcast/Deploy.s.sol/56/run-latest.json
export VAULT=$(node -p "require('./$B').returns['0'].value")
export POOL=$(node -p "require('./$B').returns['1'].value")
for C in "$VAULT" "$POOL"; do
  cast call "$C" "admin()(address)" --rpc-url "$BSC_RPC_URL"     # $FLOATLINE_SAFE
  cast call "$C" "paused()(bool)" --rpc-url "$BSC_RPC_URL"       # true
  cast call "$C" "asset()(address)" --rpc-url "$BSC_RPC_URL"     # $USDT
  cast call "$C" "registry()(address)" --rpc-url "$BSC_RPC_URL"  # $REGISTRY
done
cp "$B" ~/floatline-deploy-broadcast-56.json                     # a backup outside the repository
```

`contracts/broadcast/` and `contracts/cache/` are gitignored. `deployments/bsc-mainnet.json`
(step 6) is the committed record; the backup is the raw file it was made from.

**If the check fails:**

- Forge stopped after sending something (a timeout, a receipt error, a dropped transaction):
  run the same command again with `--resume` added. It finishes the pending transactions and never
  deploys a second pair. `cast nonce "$DEPLOYER" --rpc-url "$BSC_RPC_URL"` shows how many went out.
- `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.` printed but verification failed, or the command exited
  with an error after it: the contracts are deployed. Do not deploy again. Go to step 5.
- `insufficient funds` before anything was sent (the nonce has not moved): fund the deployer and
  run the same command again.
- `admin()` is not the Safe: do not wire or announce this pair. Nobody has used it, so redeploy
  with the right `FLOATLINE_SAFE`; `apply:deployment` then needs `--replace`.

## 5. Verify on BscScan (fallback)

**Who:** the assistant can prepare and run it. It needs the Etherscan key in the shell, no wallet
key.

Skip this step if step 4 verified both contracts. To check, run the first command below: it
prints `is already verified` and sends nothing new.

**Command.** All three constructor arguments are addresses (asset, registry, admin), the same for
both contracts:

```
cd contracts
ARGS=$(cast abi-encode "constructor(address,address,address)" "$USDT" "$REGISTRY" "$FLOATLINE_SAFE")
forge verify-contract "$VAULT" src/JobVault.sol:JobVault --chain 56 --watch \
  --constructor-args "$ARGS" --compiler-version 0.8.26 --num-of-optimizations 200
forge verify-contract "$POOL" src/FloatPool.sol:FloatPool --chain 56 --watch \
  --constructor-args "$ARGS" --compiler-version 0.8.26 --num-of-optimizations 200
```

`$ARGS` must equal `encodedConstructorArgs` in `deployments/bsc-mainnet.json` once step 6 has run.
`--guess-constructor-args --rpc-url "$BSC_RPC_URL"` reads them from the deploy transaction
instead.

**Check:** each command ends with `Contract successfully verified`, and running it again prints
`is already verified`. The pages `https://bscscan.com/address/$VAULT#code` and
`https://bscscan.com/address/$POOL#code` show the source.

**If the check fails:**

- `Bytecode does not match` or `Unable to verify`: the local build is not what was deployed.
  Check out the commit forge recorded
  (`node -p "require('./broadcast/Deploy.s.sol/56/run-latest.json').commit"`), run
  `git submodule update --init --recursive` and `forge build --force`, and try again.
- `Invalid API Key`, or a plan or tier error: the key must come from etherscan.io (API V2). If the
  plan is the problem, upload by hand:

  ```
  forge verify-contract "$VAULT" src/JobVault.sol:JobVault --chain 56 \
    --show-standard-json-input > /tmp/JobVault.standard-input.json
  forge verify-contract "$POOL" src/FloatPool.sol:FloatPool --chain 56 \
    --show-standard-json-input > /tmp/FloatPool.standard-input.json
  echo "${ARGS#0x}"
  ```

  These send nothing, but `foundry.toml`'s `[etherscan]` entry still needs `ETHERSCAN_API_KEY`
  to have a value: prefix `ETHERSCAN_API_KEY=unused` if there is no key. Then, for each contract,
  open `https://bscscan.com/verifyContract?a=<address>` and choose compiler type
  *Solidity (Standard-Json-Input)*, compiler `v0.8.26+commit.8a97fa7a`, licence *MIT*; upload
  its standard-input file and paste the `echo` output (the arguments without `0x`) as the
  constructor arguments. The optimizer runs and EVM version (`cancun`) are inside the file. Keep
  the files out of the repository.

## 6. Record the deployment

**Who:** the assistant can run it. It reads the chain and writes two files; it signs nothing.

**Command:**

```
cd backend
npm ci --no-audit --no-fund
npm run apply:deployment -- --broadcast ../contracts/broadcast/Deploy.s.sol/56/run-latest.json \
  --merchant <team wallet that receives dataset payments> \
  --website https://floatline-sooty.vercel.app
```

With `BSC_RPC_URL` set, it looks up both deploy transactions on chain and reads the Safe from
`admin()` on both contracts. It writes `jobVault`, `floatPool` and `deploymentBlock` (plus the
merchant and website) into `skills/floatline/config.json` without touching any other line, and
writes `deployments/bsc-mainnet.json`. The API URL is not known until step 11; that step runs it
again with `--api-url`, which is safe because applying the same deployment twice changes nothing
else. `--dry-run` shows the changes without writing.

**Check:**

```
git diff -- skills/floatline/config.json      # only jobVault, floatPool, deploymentBlock, merchant.address, website
node -p "const m = require('../deployments/bsc-mainnet.json'); [m.chainId, m.contracts.JobVault.address, m.contracts.FloatPool.address, m.safe, m.deploymentBlock, m.contracts.JobVault.creationCodeMatchesBuild, m.contracts.FloatPool.creationCodeMatchesBuild, m.git.contractsClean].join('\n')"
FLOATLINE_RPC_URL="$BSC_RPC_URL" node ../skills/floatline/scripts/floatline.mjs status
```

The manifest shows chain 56, `$VAULT`, `$POOL`, `$FLOATLINE_SAFE`, the deploy block and three
times `true`. `status` shows both contracts paused with the Safe as admin.

**If the check fails:** the script explains every refusal in one line. The usual ones:

- `is not on the chain at ...`: the file is from a rehearsal, or `BSC_RPC_URL` is wrong.
- `could not look up`: the node keeps no history that far back; use the keyed RPC.
- `config.json already has jobVault`: another deployment is recorded. Read stop rule 1 before
  using `--replace`.
- A warning that the artifacts or the commit do not match: run `forge build` at the deployed commit
  and apply again, so the manifest's compiler settings are the deployed ones.

## 7. Generate the Safe batches

**Who:** the assistant can prepare them. The owner chooses the customers and the seed.

The customers are the team's pilot customer wallets whose jobs may draw advances. Each must hold an
Agent ID, or batch A reverts as a whole:

```
cast call "$REGISTRY" "balanceOf(address)(uint256)" <customer> --rpc-url "$BSC_RPC_URL"   # 1
cast call "$REGISTRY" "handleOf(address)(string)" <customer> --rpc-url "$BSC_RPC_URL"     # its handle
```

The seed is what the team puts in the pool. One Agent ID may borrow at most 10% of the pool, so a
full 2 USDT advance needs at least 20 USDT in it; the deploy-runbook test uses 60. The Safe must
hold the seed in USDT before batch B:

```
cast call "$USDT" "balanceOf(address)(uint256)" "$FLOATLINE_SAFE" --rpc-url "$BSC_RPC_URL"
```

**Command:**

```
cd backend
npm run safe:batches -- --safe "$FLOATLINE_SAFE" --vault "$VAULT" --pool "$POOL" \
  --customers <customer1>,<customer2> --seed 60
```

It writes two Transaction Builder files, batch A and batch B, and prints where.

**Check.** Read both files call by call before anyone signs (`npm run safe:batches -- --help`
says how the seed is written):

| Batch | # | Contract | Call |
| --- | --- | --- | --- |
| A | 1 | JobVault | `wireFloatPool($POOL)` |
| A | 2 | FloatPool | `wireJobVault($VAULT)` |
| A | 3 | FloatPool | `setCaps(100000000000000000000, 2000000000000000000)` (100 and 2 USDT) |
| A | 4 | JobVault | `setMaxJobPayment(5000000000000000000)` (5 USDT) |
| A | 5+ | FloatPool | `grantAdvanceEligibleCustomer(<customer>)`, one per customer |
| B | 1 | FloatPool | `setPaused(false)` |
| B | 2 | USDT | `approve($POOL, <seed × 10^18>)`, exactly the seed |
| B | 3 | FloatPool | `deposit(<seed × 10^18>, $FLOATLINE_SAFE)` |
| B | 4 | JobVault | `setPaused(false)` |

The pool is unpaused before the deposit because its pause blocks deposits. Nothing can be borrowed
in between: the vault is still paused, so no job can be funded.

**If the check fails:** a wrong target, a wrong value, or an approval that is not exactly the
deposit: do not sign. Regenerate with the right flags.

## 8. Batch A, then check it

**Who:** owner only for signing; the assistant runs the check.

**Command.** In the Safe app: *Apps*, *Transaction Builder*, drop in batch A, *Create Batch*,
*Send Batch*. Compare the decoded calls with the table in step 7, sign, have the second owner
confirm, execute.

**Check:**

```
cd backend
npm run check:deployment -- --vault "$VAULT" --pool "$POOL" --safe "$FLOATLINE_SAFE" \
  --customers <customer1>,<customer2> --seed 60 --stage wired
```

By hand, the same facts:

```
cast call "$VAULT" "floatPool()(address)" --rpc-url "$BSC_RPC_URL"         # $POOL
cast call "$POOL" "jobVault()(address)" --rpc-url "$BSC_RPC_URL"           # $VAULT
cast call "$POOL" "maxTotalExposure()(uint256)" --rpc-url "$BSC_RPC_URL"   # 100000000000000000000
cast call "$POOL" "maxAdvance()(uint256)" --rpc-url "$BSC_RPC_URL"         # 2000000000000000000
cast call "$VAULT" "maxJobPayment()(uint256)" --rpc-url "$BSC_RPC_URL"     # 5000000000000000000
cast call "$VAULT" "paused()(bool)" --rpc-url "$BSC_RPC_URL"               # still true
```

**If the check fails:** a Transaction Builder batch is all or nothing: if one call reverts, none
of them apply. Find the revert on BscScan, fix the cause, regenerate and sign again.
`AgentIdRequired` means a customer has no Agent ID (drop them). `ConfigurationMismatch` means a
wrong address. `AlreadyWired` means an earlier attempt did execute: run the check to see what is
already in place. If the batch went through but a value is wrong, correct it with one more Safe
transaction; lowering a cap is immediate, raising one waits 2 days (stop rule 4). Do not start
batch B until `--stage wired` passes.

## 9. Batch B, then check it

**Who:** owner only for signing; the assistant runs the check.

**Command.** Confirm the Safe holds at least the seed in USDT (step 7), then sign and execute
batch B the same way as batch A.

**Check:**

```
npm run check:deployment -- --vault "$VAULT" --pool "$POOL" --safe "$FLOATLINE_SAFE" \
  --customers <customer1>,<customer2> --seed 60 --stage live
cast call "$USDT" "allowance(address,address)(uint256)" "$FLOATLINE_SAFE" "$POOL" --rpc-url "$BSC_RPC_URL"  # 0
cast call "$POOL" "totalAssets()(uint256)" --rpc-url "$BSC_RPC_URL"                                       # the seed
cast call "$POOL" "paused()(bool)" --rpc-url "$BSC_RPC_URL"                                               # false
cast call "$VAULT" "paused()(bool)" --rpc-url "$BSC_RPC_URL"                                              # false
```

To look at the seeded pool before opening the vault, sign batch B without its last call, run the
check with `--stage seeded`, then sign `JobVault.setPaused(false)` alone and run `--stage live`.

**If the check fails:** if the batch reverted, nothing changed; the usual cause is too little USDT
in the Safe. Top up and send it again. If the allowance is not 0, set it to 0 from the Safe
(`USDT.approve($POOL, 0)`) before anything else. If anything else looks wrong after batch B,
pause both contracts from the Safe (stop rule 5); the Safe can take the seed back with
`FloatPool.withdraw(<amount>, $FLOATLINE_SAFE, $FLOATLINE_SAFE)`, which works while paused.

## 10. Smoke job

**Who:** owner only for the transactions: two team members each confirm their own in their own
Agentic Wallet. The assistant prepares every command and reads the results.

Two team wallets with different Agent IDs: `OPERATOR`, and `CUSTOMER`, one of the customers
approved in batch A. A 3 USDT job draws a 1.5 USDT advance (50% starting rate) with a 0.03 USDT
fee. A repayment is credited at most once per operator and customer pair, ever, so the smoke job
uses up this pair's one credit.

**Command.** In `skills/floatline/`. Every `calldata` line is one transaction and follows
SKILL.md's "Sending any transaction" pattern exactly: preview, the wallet owner's explicit yes,
execute, then `tx --hash` until it is confirmed. Nothing is batched and no confirmation is
skipped.

```
cd skills/floatline
node scripts/floatline.mjs terms --out /tmp/smoke-terms.json --title "Smoke test" \
  --deliverable "One line of text" --criteria "Delivered before the deadline" \
  --operator "$OPERATOR" --customer "$CUSTOMER" --price 3
node scripts/floatline.mjs calldata createJob --operator "$OPERATOR" --customer "$CUSTOMER" \
  --price 3 --terms-file /tmp/smoke-terms.json --from "$OPERATOR"        # prints the job ID: JOB
node scripts/floatline.mjs calldata approve --job "$JOB" --from "$CUSTOMER"      # exactly 3 USDT
node scripts/floatline.mjs calldata fund --job "$JOB" --from "$CUSTOMER"
node scripts/floatline.mjs quote --job "$JOB"                                    # 1.50 principal, 0.03 fee
node scripts/floatline.mjs calldata requestAdvance --job "$JOB" --from "$OPERATOR"
node scripts/floatline.mjs calldata startWork --job "$JOB" --from "$OPERATOR"
echo "smoke test delivery" > /tmp/smoke-delivery.txt
node scripts/floatline.mjs calldata submitDelivery --job "$JOB" --file /tmp/smoke-delivery.txt --from "$OPERATOR"
node scripts/floatline.mjs calldata acceptDelivery --job "$JOB" --from "$CUSTOMER"
```

**Check:**

```
node scripts/floatline.mjs tx --hash <acceptDelivery transaction hash>
node scripts/floatline.mjs job --job "$JOB"
node scripts/floatline.mjs credit --address "$OPERATOR"
```

The settlement's USDT transfers, in order: JobVault to FloatPool 1.53 (principal plus fee), then
JobVault to the operator 1.47. The job is `Accepted`, and the operator's rate is now 55%.

**If the check fails:** a `calldata` command whose simulation fails has sent nothing: read its
`hint`. `CustomerNotAdvanceEligible` means the customer is not in batch A. `CapExceeded` means the
pool holds less than ten times the advance. If the pool was not paid first, stop: pause both
contracts and find out why before anyone else uses them.

## 11. Host the backend

**Who:** owner only for the host account and its secrets; the assistant can prepare the commands
and run the checks.

The backend is one Node server with the indexer running inside it. The host must give it:

- **Always on.** No sleeping, scale to zero or serverless: the index only moves while the process
  runs, every 15 seconds.
- **Exactly one instance**, with a **persistent volume at `/data`** for the SQLite index.
- **HTTPS**, from the host or a reverse proxy in front of port 8787.

**Command.** Build after step 6, because the image copies `skills/floatline/config.json` in:

```
docker build -f backend/Dockerfile -t floatline-backend .
docker volume create floatline-data
read -rs FLOATLINE_RPC_URL && export FLOATLINE_RPC_URL
read -rs FLOATLINE_LOGS_RPC_URL && export FLOATLINE_LOGS_RPC_URL
docker run -d --name floatline-backend --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v floatline-data:/data \
  -e FLOATLINE_RPC_URL -e FLOATLINE_LOGS_RPC_URL \
  -e CORS_ORIGIN=https://floatline-sooty.vercel.app \
  -e MERCHANT_ADDRESS=<team merchant wallet> \
  -e TEAM_ADDRESSES=<team wallet>,<team wallet> \
  -e DB_PATH=/data/floatline.sqlite \
  floatline-backend
caddy reverse-proxy --from <api host> --to 127.0.0.1:8787       # run as a service; or the host's own HTTPS
```

`-e NAME` with no value passes the variable from the shell, so the keyed URLs are in neither a
file nor the shell history. On a managed platform, set the same variables in its secret settings,
mount a volume at `/data`, keep one instance always running, and use `/health` as the health
check.

| Variable | Value |
| --- | --- |
| `FLOATLINE_RPC_URL` | RPC for reads, comma separated. Optional: defaults to `rpcUrls` in config.json. |
| `FLOATLINE_LOGS_RPC_URL` | Keyed RPC for `eth_getLogs` that keeps logs back to `deploymentBlock`. Needed: a public node drops them within hours. |
| `CORS_ORIGIN` | `https://floatline-sooty.vercel.app` |
| `MERCHANT_ADDRESS` | The team wallet that receives dataset payments. An address only; the server holds no key. |
| `TEAM_ADDRESSES` | Team wallets, comma separated, flagged as team on the holder count. |
| `DB_PATH` | `/data/floatline.sqlite` (the image's default) |
| `PORT` | 8787 by default; set it only if the host assigns one. |

The other settings in `backend/.env.example` have the right defaults.

**Check:**

```
export API_URL=https://<api host>
curl -s "$API_URL/health"
curl -s "$API_URL/api/pool" | head -c 400; echo
curl -s -D - -o /dev/null -H "Origin: https://floatline-sooty.vercel.app" "$API_URL/api/stats" | grep -i access-control-allow-origin
curl -s "$API_URL/api/jobs?limit=5" | head -c 400; echo
docker logs --tail 20 floatline-backend
```

`/health` shows `"ok":true`, `"chainId":56`, `"contractsDeployed":true`,
`"merchantConfigured":true` and `"indexError":null`, and `indexedThrough` grows when it is asked
again a minute later. `/api/pool` names the Safe. The CORS header names the website. The smoke job
is in `/api/jobs` as `Accepted`.

**If the check fails:**

- `contractsDeployed: false`: the image was built before step 6. Rebuild it.
- `indexError` set, or `503 index_unavailable`: `FLOATLINE_LOGS_RPC_URL` is missing or its node
  does not keep logs back to the deployment block. Set a keyed one and restart the container.
- The container exits with `unable to open database file`: `/data` is not writable by the
  image's `node` user (uid 1000). `docker run --rm -v floatline-data:/data busybox chown 1000:1000 /data`.
- The CORS header is missing or names another origin: fix `CORS_ORIGIN`.
- `indexedThrough` starts again from the deployment block after a restart: the volume is not
  persistent.

Then put the API URL into the config:

```
cd backend
npm run apply:deployment -- --broadcast ../contracts/broadcast/Deploy.s.sol/56/run-latest.json --api-url "$API_URL"
git diff -- ../skills/floatline/config.json        # apiUrl and merchant.baseUrl, nothing else
node ../skills/floatline/scripts/floatline.mjs merchant catalog
```

The server itself does not read `apiUrl`, so the image needs no rebuild for it.

## 12. Point the website at the API

**Who:** owner only (the Vercel account).

**Command.** In the Vercel project whose root is `web/`:

```
cd web
vercel env add NEXT_PUBLIC_API_URL production       # paste $API_URL, no trailing slash
vercel --prod
```

Or in the dashboard: *Settings*, *Environment Variables*, add `NEXT_PUBLIC_API_URL` for
Production, then *Deployments*, *Redeploy*. `NEXT_PUBLIC_` values are built into the site, so
nothing changes until the redeploy.

**Check:**

```
API_HOST=${API_URL#https://}
SITE=https://floatline-sooty.vercel.app
curl -s "$SITE/" | grep -o '/_next/static/[^"]*\.js' | sort -u | while read -r f; do
  curl -s "$SITE$f" | grep -q "$API_HOST" && echo "API URL is in $f"; done
```

At least one line. Then open `$SITE/pool/`: it shows the Safe, the caps and the seed, not the
waiting screen; `$SITE/jobs/` lists the smoke job.

**If the check fails:** no line means the live build predates the variable, or the variable is
set for Preview only: set it for Production and redeploy. The pages load but show an error: run
the CORS check from step 11, and `curl -s "$API_URL/health"`.

## 13. Commit and push the record

**Who:** the assistant can prepare the commit; the owner pushes.

**Command.** Fill in the remaining placeholders first: in `PERMISSIONS.md` the Safe, owners,
threshold and both contract addresses (step 1), and in `README.md` the status note, which still
says nothing is deployed.

```
git add deployments/bsc-mainnet.json skills/floatline/config.json PERMISSIONS.md README.md
git commit -m "Record the BSC mainnet deployment"
git push
```

**Check:**

```
git show --stat HEAD           # exactly those four files
git status --short             # nothing left over
git check-ignore -q contracts/broadcast && echo "broadcast stays local"
```

The manifest's `git.commit` is the commit the contracts were deployed from, not this new one.
That is intended: it is the commit that reproduces the bytecode.

**If the check fails:** an extra file in the commit (a broadcast file, a standard-input file, a
`.env`): `git reset --soft HEAD~1`, unstage it and commit again before pushing. A rejected push:
pull and rebase; never force-push over someone else's work.
