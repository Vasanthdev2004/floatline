# Mainnet launch runbook

Everything that happens on deploy day, in order, for BSC mainnet (chain 56). The README keeps the
short version; this is the one to follow.

Floatline is one contract, `JobVault`. The deploy creates it paused, with the team's Safe as admin,
and the Safe then sends two transactions: the job cap, then the unpause. There is no pool, no seed,
no deposit and no customer list, and the Safe approves no token at any point.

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

`BSC_RPC_URL` must be a provider endpoint with a key, not a public node. Public BSC nodes drop
event logs after a few hours, some refuse state older than about a minute, and several steps
below read both. bsc-rpc.publicnode.com also answers a lookup of a transaction it does not know
yet with HTTP 403 ("archive requests require a personal token"), so `forge script --broadcast`
fails while waiting for its own receipt there, even when the transaction went through.

One Etherscan API V2 key covers BscScan: `contracts/foundry.toml` sends it to
`https://api.etherscan.io/v2/api?chainid=56`. Etherscan says verification stays available to free
keys on every chain, while most other BSC API calls need a paid plan. If `--verify` answers with a
plan or tier error, use the manual upload in step 5, which needs no key.

Fixed addresses, used throughout:

```
export USDT=0x55d398326f99059fF775485246999027B3197955       # BSC USDT, 18 decimals
export REGISTRY=0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F   # Agent ID registry
```

USDT on BSC has 18 decimals, so 5 USDT is `5000000000000000000` on chain.

Floatline charges no protocol fee; each user pays BSC network gas. That includes the team: the
deployer pays the deploy's gas, and the owner who executes each Safe transaction pays its gas
from their own wallet.

## Stop rules

1. **Never redeploy once anyone outside the team has interacted.** The 30-holder count and every
   Agent ID's credit record belong to this one contract address. A new JobVault starts from zero
   and the old history does not carry over. Before outside holders arrive a redeploy is possible
   (`apply:deployment --replace`), never after. `npm run gate` in `backend/` lists who has
   interacted.
2. **Never an EOA as admin.** `FLOATLINE_SAFE` must be the team's Safe. `Deploy.s.sol` refuses an
   address with no code and `apply:deployment` refuses an admin with no code, but any other
   contract would pass both, so step 1's owner and threshold check is the real test. Never start
   `transferAdmin` to a plain wallet either.
3. **Exact approvals only.** The Safe approves nothing: its two transactions set the job cap and
   unpause, and `safe:batches` refuses a file that holds an approval. Every holder approves
   exactly the job price, and JobVault refuses `fund` and `postJob` with `AllowanceNotExact`
   when the allowance is anything else. Never sign an approval for
   `115792089237316195423570985008687907853269984665640564039457584007913129639935` (the maximum)
   or any amount other than the price of the job it pays for.
4. **The 2-day timelock.** The admin handoff is the only timelocked action:
   `transferAdmin(newAdmin)` starts a wait of `ADMIN_TRANSFER_DELAY = 2 days`, then the new admin
   calls `acceptAdmin()`. The current admin cancels with `transferAdmin(<current admin>)`. Moving
   to a new Safe therefore takes two days and two transactions. Not timelocked: the job cap
   (`setMaxJobPayment`, 2 to 20 USDT) and pausing.
5. **Stop at the first failed check.** Do not sign the next Safe transaction and do not announce
   anything. The brake is pausing: from the Safe, `JobVault.setPaused(true)` stops new jobs
   (`createJob`, `fund`, `postJob`, `claimJob`), new asks and releases. Everything else stays
   open while paused: starting work, delivering, accepting, finalizing, disputing, refunding
   (the customer's refund of an idle claim included), cancelling, declining an ask and the
   operator withdrawing its ask.
6. **Never re-run the deploy command to retry it.** Add `--resume` instead. Without it, forge
   deploys a second JobVault.
7. **No secrets in files.** No private key, keyed RPC URL or API key goes into the repository,
   a committed `.env`, or a Docker image.
8. **Every transaction is confirmed by its sender.** The deploy is signed by the deployer key, the
   setup by the Safe's owners in the Safe app, and the smoke job by each team member in their own
   wallet. Nothing in this repository signs or sends a transaction.

## Optional: rehearse on a local fork

**Who:** the assistant can run it. Nothing leaves the machine: the deployer and the Safe are
impersonated on a local copy of BSC, and BSC itself is only read.

```
cd backend
npm ci --no-audit --no-fund
npm run rehearse:fork
cd ..
```

It forks BSC, deploys with the unmodified `Deploy.s.sol`, generates and sends the two Safe
transactions from their files, runs the smoke job of step 10 between two real Agent ID holders,
checks every USDT movement, the credit change and that every allowance ends at 0, and then starts
the backend against the fork and checks the holder count, the job and its negotiation thread. It
ends with a PASS / FAIL table. Forge's broadcast, cache and build files go to a temporary folder,
so `contracts/broadcast/Deploy.s.sol/56/`, which the real deploy writes, is never touched; the run
checks that and fails if it changed. Do not rehearse by hand with `forge script --broadcast`
against an anvil fork: the fork keeps chain id 56, so forge would write its record over the real
deploy's `run-latest.json`.

If ports 8570 or 8571 are taken, set `REHEARSE_ANVIL_PORT` and `REHEARSE_API_PORT`.

**Check:** the last line reads `Rehearsal PASS.` and the command exits 0.

**If the check fails:** `Archive requests require a personal token` means the fork's upstream is
a public node that has already dropped the fork block's state: export the keyed RPC as
`BSC_RPC_URL` and run again straight away. Anything else is a real problem: fix it before step 3.

## The browser route: the launch page

**Who:** owner only for the transactions, each confirmed in the owner's own browser wallet. The
assistant starts the page and reads the checks.

Steps 1 to 9 below can also run from a browser wallet instead of a keystore: a local page walks
through them in order, and the wallet signs each transaction after its owner reads it there. No
private key is imported anywhere, and no keyed RPC is needed to deploy.

The page does not run the tests or the dry run of step 3. Run `forge test` in `contracts/` first
(`PROVEN.md` records the latest full run), from a committed tree.

```
cd backend
npm ci --no-audit --no-fund
npm run launch          # then open http://127.0.0.1:8790 in the browser that has the wallet
```

The page, in order:

1. **Connect the wallet** on BNB Smart Chain. It pays the gas of every step (about 6.3 million
   gas in all, under 0.001 BNB at 0.05 gwei) and gets no powers over the contract.
2. **The Safe.** Either a new Safe made from the official Safe 1.4.1 contracts on BSC, with the
   connected wallet as its one owner (the server compares the factory's, the singleton's and the
   fallback handler's code with their published hashes first), or an existing official Safe: a
   Safe proxy whose singleton is a published Safe 1.3.0, 1.4.1 or 1.5.0 singleton with its
   published code, with a matching `VERSION()` and a usable owner set and threshold. Preparing
   a new Safe again offers the same transaction (same salt, same address), so it can only be
   created once. A one-owner Safe means that one wallet holds the admin powers: say so in
   `PERMISSIONS.md`. Owners can be added later in the Safe app with no waiting period; moving
   the admin to another address is the 2-day handoff.
3. **Deploy JobVault**, built by `forge build` from the committed `contracts/` (the page refuses
   uncommitted changes there), paused, with the Safe as admin. The page then runs
   `check:deployment --stage deployed`. It never prepares a deploy once one is recorded in its
   progress, in `config.json` or in `deployments/bsc-mainnet.json`. Before preparing another
   after an unanswered one, it reads every contract the wallet created since for a JobVault with
   this Safe as admin, and if the earlier one was handed to the wallet, it asks the owner to
   confirm that the wallet shows nothing pending.
4. **Record the deployment** with `apply:deployment -- --tx <deploy hash> --deploy-commit <commit>`
   (optionally with the merchant wallet). This is step 6 below, read from the chain instead of a
   broadcast file; `--tx` refuses a creation code that is not this build's JobVault byte for
   byte.
5. **Safe transaction 1**, the job cap. The page reruns `check:deployment --stage deployed` on
   the chain as it is now before preparing it, and `--stage capped` after.
6. **Safe transaction 2**, the unpause. The page reruns `--stage capped` before preparing it and
   `--stage live` after. When `live` passes the launch is complete, and the page prepares no
   further Safe transaction: pausing and the job cap are the Safe's from then on.
7. **The source on BscScan**: the standard-input file and constructor arguments for the manual
   upload of step 5 below, or a direct verification when `ETHERSCAN_API_KEY` is set where the
   page runs.

Steps 5 and 6 go straight from the wallet only when the connected wallet is the Safe's one and
only owner: the Safe accepts its owner's own call as that owner's signature. Any other Safe gets the
Transaction Builder file of step 7 below, signed in the Safe app as in steps 8 and 9, and the
page reads the chain to see when it has executed.

Every transaction is prepared by the local server for one wallet, and checked when it confirms:
the page counts it only if its sender, target, data and value are exactly what was prepared for
that step. A preparation made for one account cannot be handed to the wallet after a switch to
another. The server listens on 127.0.0.1 only and refuses requests from any other site, and a
keyed `BSC_RPC_URL` never reaches the page, the progress file or the terminal. Progress is kept
in `backend/.launch/` (gitignored), so closing the page loses nothing. Reads go through
`BSC_RPC_URL` when it is set, otherwise through the first node in `config.json` that answers a
receipt lookup.

**Rehearse it first:** `npm run rehearse:launch` in `backend/` runs the page on a local fork of
BSC in headless Chrome, with a stand-in wallet, through every step, and checks the chain and
the written files after (needs Foundry and Chrome or Edge; nothing is sent to BSC).

After the page: steps 10 to 13 (the smoke job, the backend, the website, the commit). Step 11's
API URL goes in with the deploy transaction instead of a broadcast file, with `BSC_RPC_URL` set:

```
cd backend
M=../deployments/bsc-mainnet.json
npm run apply:deployment -- --tx "$(node -p "require('$M').contracts.JobVault.deployTx")" \
  --deploy-commit "$(node -p "require('$M').git.deployCommit")" --api-url "$API_URL"
```

## 1. Create the Safe

**Who:** owner only.

**Command.** At [app.safe.global](https://app.safe.global), pick BSC (the Safe app lists it as
"BNB Smart Chain"), then *Create account*.

- Owners: three wallets held by three different people, ideally hardware wallets, none of them on
  the machine that holds the deployer key.
- Threshold: 2 of 3. A 1-of-2 Safe works, but then either key alone can pause, change the job cap
  and rule on disputes; if that is the setup, say so plainly in `PERMISSIONS.md`.
- Do not post, fund or take jobs from the Safe itself. JobVault refuses a ruling from an admin
  that is the job's customer or operator, so a dispute on such a job could not be ruled.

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

**Command.** Use a fresh key that has never been used for anything else. It only pays gas:
JobVault takes the Safe as admin, so the deployer has no powers once the deploy is done.

```
cast wallet import floatline-deployer --interactive
export DEPLOYER=$(cast wallet address --account floatline-deployer)
```

`--interactive` asks for the private key and a password without echoing them, and stores an
encrypted keystore in `~/.foundry/keystores/`. `cast wallet address` asks for the password.

Send it BNB for gas: at least ten times the "Estimated amount required" the dry run prints in step
3. The fork rehearsal estimated about 5.8 million gas, 0.0003 BNB at 0.05 gwei, so 0.01 BNB leaves
a wide margin.

**Check:**

```
cast balance "$DEPLOYER" --ether --rpc-url "$BSC_RPC_URL"    # the BNB you sent
cast nonce "$DEPLOYER" --rpc-url "$BSC_RPC_URL"              # 0 for a fresh key
N=$(cast nonce "$DEPLOYER" --rpc-url "$BSC_RPC_URL")
cast compute-address "$DEPLOYER" --nonce "$N"                # where JobVault will be
```

Send nothing else from the deployer until step 4, or this address moves.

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
JobVault        <the address from step 2>
admin (Safe)    <$FLOATLINE_SAFE>
vault paused    true
Next, two Safe transactions to the JobVault, in this order:
  1. setMaxJobPayment(uint256) 5000000000000000000
  2. setPaused(false)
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
still deploys JobVault and only then fails at verification:

```
test -n "$ETHERSCAN_API_KEY" && echo "key set" || echo "NO KEY: drop --verify and use step 5"
cd contracts
forge script script/Deploy.s.sol --rpc-url "$BSC_RPC_URL" \
  --account floatline-deployer --sender "$DEPLOYER" \
  --broadcast --slow --verify
```

It asks for the keystore password. `--slow` waits for the transaction to confirm.

**Check.** The output contains `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.`, then (with `--verify`)
one successful verification. Then:

```
B=broadcast/Deploy.s.sol/56/run-latest.json
export VAULT=$(node -p "require('./$B').returns['0'].value")
cast call "$VAULT" "admin()(address)" --rpc-url "$BSC_RPC_URL"           # $FLOATLINE_SAFE
cast call "$VAULT" "paused()(bool)" --rpc-url "$BSC_RPC_URL"             # true
cast call "$VAULT" "maxJobPayment()(uint256)" --rpc-url "$BSC_RPC_URL"   # 0
cast call "$VAULT" "asset()(address)" --rpc-url "$BSC_RPC_URL"           # $USDT
cast call "$VAULT" "registry()(address)" --rpc-url "$BSC_RPC_URL"        # $REGISTRY
cp "$B" ~/floatline-deploy-broadcast-56.json                             # a backup outside the repository
```

`contracts/broadcast/` and `contracts/cache/` are gitignored. `deployments/bsc-mainnet.json`
(step 6) is the committed record; the backup is the raw file it was made from.

**If the check fails:**

- Forge stopped after sending something (a timeout, a receipt error, a dropped transaction):
  run the same command again with `--resume` added. It finishes the pending transaction and never
  deploys a second JobVault. `cast nonce "$DEPLOYER" --rpc-url "$BSC_RPC_URL"` shows how many
  went out.
- `ONCHAIN EXECUTION COMPLETE & SUCCESSFUL.` printed but verification failed, or the command exited
  with an error after it: JobVault is deployed. Do not deploy again. Go to step 5.
- `insufficient funds` before anything was sent (the nonce has not moved): fund the deployer and
  run the same command again.
- `admin()` is not the Safe: do not set up or announce this JobVault. Nobody has used it, so
  redeploy with the right `FLOATLINE_SAFE`; `apply:deployment` then needs `--replace`.

## 5. Verify on BscScan (fallback)

**Who:** the assistant can prepare and run it. It needs the Etherscan key in the shell, no wallet
key.

Skip this step if step 4 verified JobVault. To check, run the first command below: it prints
`is already verified` and sends nothing new.

**Command.** The three constructor arguments are addresses (asset, registry, admin):

```
cd contracts
ARGS=$(cast abi-encode "constructor(address,address,address)" "$USDT" "$REGISTRY" "$FLOATLINE_SAFE")
forge verify-contract "$VAULT" src/JobVault.sol:JobVault --chain 56 --watch \
  --constructor-args "$ARGS" --compiler-version 0.8.26 --num-of-optimizations 200
```

`$ARGS` must equal `contracts.JobVault.encodedConstructorArgs` in `deployments/bsc-mainnet.json`
once step 6 has run. `--guess-constructor-args --rpc-url "$BSC_RPC_URL"` reads them from the
deploy transaction instead.

**Check:** the command ends with `Contract successfully verified`, and running it again prints
`is already verified`. The page `https://bscscan.com/address/$VAULT#code` shows the source.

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
  echo "${ARGS#0x}"
  ```

  This sends nothing, but `foundry.toml`'s `[etherscan]` entry still needs `ETHERSCAN_API_KEY`
  to have a value: prefix `ETHERSCAN_API_KEY=unused` if there is no key. Then open
  `https://bscscan.com/verifyContract?a=$VAULT` and choose compiler type
  *Solidity (Standard-Json-Input)*, compiler `v0.8.26+commit.8a97fa7a`, licence *MIT*; upload
  the standard-input file and paste the `echo` output (the arguments without `0x`) as the
  constructor arguments. The optimizer runs and EVM version (`cancun`) are inside the file. Keep
  the file out of the repository.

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

The broadcast must hold exactly one creation, JobVault; anything else is refused. With
`BSC_RPC_URL` set, it looks up the deploy transaction on chain and reads the Safe from JobVault's
`admin()`. It writes `jobVault` and `deploymentBlock` (plus the merchant and website) into
`skills/floatline/config.json` without touching any other line, and writes
`deployments/bsc-mainnet.json`. The API URL is not known until step 11; that step runs it again
with `--api-url`, which is safe because applying the same deployment twice changes nothing else.
`--dry-run` shows the changes without writing.

**Check:**

```
git diff -- ../skills/floatline/config.json   # only jobVault, deploymentBlock, merchant.address, website
node -p "const m = require('../deployments/bsc-mainnet.json'); [m.chainId, m.contracts.JobVault.address, m.safe, m.deploymentBlock, m.contracts.JobVault.creationCodeMatchesBuild, m.git.contractsClean].join('\n')"
FLOATLINE_RPC_URL="$BSC_RPC_URL" node ../skills/floatline/scripts/floatline.mjs status
```

The manifest shows chain 56, `$VAULT`, `$FLOATLINE_SAFE`, the deploy block and two times `true`.
`status` shows JobVault paused with the Safe as admin.

**If the check fails:** the script explains every refusal in one line. The usual ones:

- `is not on the chain at ...`: the file is from a rehearsal, or `BSC_RPC_URL` is wrong.
- `could not look up`: the node keeps no history that far back; use the keyed RPC.
- `config.json already has jobVault`: another deployment is recorded. Read stop rule 1 before
  using `--replace`.
- `The broadcast also creates ...`: the file is not from this repository's `Deploy.s.sol`.
- A warning that `config.json` still has a `floatPool` address: the script never writes that
  key. Remove the line by hand, in the same commit as step 13.
- A warning that the artifacts or the commit do not match: run `forge build` at the deployed commit
  and apply again, so the manifest's compiler settings are the deployed ones.

## 7. Generate the two Safe transactions

**Who:** the assistant can prepare them. Nothing is chosen here: the plan is fixed.

**Command:**

```
cd backend
npm run safe:batches -- --safe "$FLOATLINE_SAFE" --vault "$VAULT"
```

It reads the chain first and refuses on any mismatch: code at the Safe and at JobVault, JobVault
on USDT and the Agent ID registry with this repository's constants, the Safe as admin with no
handoff under way, no job cap other than 5 USDT, and no USDT allowance from the Safe to JobVault.
On chain 56 it refuses to run without an RPC (`--offline` writes drafts only, never for signing).
It then writes two Transaction Builder files into `backend/safe-batches/` and prints every call.

**Check.** Read both files call by call before anyone signs:

| File | # | Contract | Call |
| --- | --- | --- | --- |
| `1-setMaxJobPayment.json` | 1 | JobVault | `setMaxJobPayment(5000000000000000000)` (5 USDT) |
| `2-setPaused-false.json` | 1 | JobVault | `setPaused(false)` |

Each file holds exactly one call, to `$VAULT`, with value 0. Neither approves anything. A second
signer checks the files independently:

```
npm run safe:batches -- --safe "$FLOATLINE_SAFE" --vault "$VAULT" --verify
```

The order matters and the contract enforces it: `setPaused(false)` reverts with `CapNotSet` while
the job cap is 0.

**If the check fails:** a wrong target, a wrong value, an extra call, any approval, or a
`--verify` mismatch: do not sign. Regenerate and compare again. A refusal on the chain checks
names the mismatch; fix its cause (usually the wrong `--vault` or `--safe`) and run it again.

## 8. Transaction 1: the job cap, then check it

**Who:** owner only for signing; the assistant runs the check.

**Command.** In the Safe app: *Apps*, *Transaction Builder*, drop in `1-setMaxJobPayment.json`,
*Create Batch*, *Send Batch*. Compare the decoded call with the table in step 7, sign, have the
second owner confirm, execute.

**Check:**

```
cd backend
npm run check:deployment -- --vault "$VAULT" --safe "$FLOATLINE_SAFE" --stage capped
cast call "$VAULT" "maxJobPayment()(uint256)" --rpc-url "$BSC_RPC_URL"     # 5000000000000000000
cast call "$VAULT" "paused()(bool)" --rpc-url "$BSC_RPC_URL"               # still true
```

`check:deployment` ends with every check PASS.

**If the check fails:** if the transaction reverted, nothing changed: find the revert on BscScan.
`NotAuthorized` means the Safe is not JobVault's admin (back to step 4's check). If it went through
with a wrong value, correct it with one more `setMaxJobPayment` from the Safe; the cap is not
timelocked. Do not send transaction 2 until `--stage capped` passes.

## 9. Transaction 2: open the vault, then check it

**Who:** owner only for signing; the assistant runs the check.

**Command.** Sign and execute `2-setPaused-false.json` the same way as transaction 1.

**Check:**

```
npm run check:deployment -- --vault "$VAULT" --safe "$FLOATLINE_SAFE" --stage live
cast call "$VAULT" "paused()(bool)" --rpc-url "$BSC_RPC_URL"                                               # false
cast call "$USDT" "allowance(address,address)(uint256)" "$FLOATLINE_SAFE" "$VAULT" --rpc-url "$BSC_RPC_URL"  # 0
```

**If the check fails:** `CapNotSet` means transaction 1 has not executed: go back to step 8. If
anything else looks wrong after transaction 2, pause JobVault from the Safe (stop rule 5) before
anyone uses it. JobVault holds no money until the first job is posted or funded, so nothing is at
risk yet.

## 10. Smoke job

**Who:** owner only for the transactions: two team members each confirm their own in their own
Agentic Wallet. The assistant prepares every command and reads the results.

Two team wallets with different Agent IDs: `CUSTOMER` posts a 3.00 USDT job and `OPERATOR` claims
it. On a fresh JobVault the operator's record starts at a 50% rate and a 1.80 USDT limit, so the
most it can ask for early on this job is min(50% of 3.00, 1.80, the budget) = 1.50. The budget is
3.00 here so it does not lower that cap. The job walks through a full negotiation: ask 1.50, a
decline suggesting 1.00, a new ask at 1.00, a release of 1.00, then delivery and acceptance. A
credit is granted at most once per operator and customer pair, ever, and each customer Agent ID
can grant at most three, so the smoke job uses this pair's one credit and one of the customer's
three. From an hour after the claim (`# 2` below) until the release (`# 6`), the operator has
not started and nothing is released, so the customer could refund the job in full (the
idle-claim refund). Nothing happens unless the customer sends that refund, which it must not do
here; run `# 2` to `# 6` without a long break anyway.

**Command.** In `skills/floatline/`, with the single-contract skill. Every `calldata` line is one
transaction and follows SKILL.md's "Sending any transaction" pattern exactly: preview, the wallet
owner's explicit yes, execute, then `tx --hash` until it is confirmed. Nothing is batched and no
confirmation is skipped.

```
cd skills/floatline
node scripts/floatline.mjs terms --out /tmp/smoke-terms.json --title "Smoke test" \
  --deliverable "One line of text" --criteria "Delivered before the deadline" \
  --posted --customer "$CUSTOMER" --price 3 --budget 3 --deadline-hours 48
# 1. post 3.00: an approval of exactly 3 USDT, then the postJob command its output prints in `then`
node scripts/floatline.mjs calldata approve --post --from "$CUSTOMER" --price 3 --budget 3 \
  --terms-file /tmp/smoke-terms.json --deadline-hours 48
node scripts/floatline.mjs calldata postJob --from "$CUSTOMER" --price 3 --budget 3 \
  --terms-file /tmp/smoke-terms.json --deadline-hours 48 --salt <salt from the approve output>   # prints the job ID: JOB
# 2. claim
node scripts/floatline.mjs calldata claimJob --job "$JOB" --terms-file /tmp/smoke-terms.json --from "$OPERATOR"
node scripts/floatline.mjs quote --job "$JOB"                                       # cap 1.50, limited by the rate
# 3. ask 1.50
node scripts/floatline.mjs calldata requestAdvance --job "$JOB" --amount 1.50 --from "$OPERATOR"
# 4. decline ask 1, suggesting 1.00
node scripts/floatline.mjs calldata declineAdvance --job "$JOB" --ask-no 1 --suggest 1.00 --from "$CUSTOMER"
# 5. ask 1.00
node scripts/floatline.mjs calldata requestAdvance --job "$JOB" --amount 1.00 --from "$OPERATOR"
# 6. release 1.00 against ask 2
node scripts/floatline.mjs calldata releaseAdvance --job "$JOB" --ask-no 2 --amount 1.00 --from "$CUSTOMER"
# 7. start
node scripts/floatline.mjs calldata startWork --job "$JOB" --from "$OPERATOR"
# 8. deliver
echo "smoke test delivery" > /tmp/smoke-delivery.txt
node scripts/floatline.mjs calldata submitDelivery --job "$JOB" --file /tmp/smoke-delivery.txt --from "$OPERATOR"
# 9. accept
node scripts/floatline.mjs calldata acceptDelivery --job "$JOB" --from "$CUSTOMER"
```

To check note publishing as well, write a note for one move with
`note --job "$JOB" --move decline --ask-no 1 --amount 1.50 --suggest 1.00 --text "..." --out /tmp/smoke-note.json`,
pass `--note-file /tmp/smoke-note.json` to that move's `calldata` line, and after it confirms run
`publish --file /tmp/smoke-note.json`. Notes are public.

**Check, on chain:**

```
node scripts/floatline.mjs tx --hash <releaseAdvance transaction hash>
node scripts/floatline.mjs tx --hash <acceptDelivery transaction hash>
node scripts/floatline.mjs job --job "$JOB"
node scripts/floatline.mjs credit --address "$OPERATOR"
cast call "$USDT" "allowance(address,address)(uint256)" "$CUSTOMER" "$VAULT" --rpc-url "$BSC_RPC_URL"   # 0
```

- The asks and the decline move no USDT.
- The release moves exactly one transfer: JobVault to the operator, 1.00.
- The acceptance moves exactly one transfer: JobVault to the operator, 2.00 (the price minus what
  was released early). Its events include `CreditRepaymentRecorded` with `credited: true`.
- The job is `Accepted`. The operator's record went from a 50% rate and a 1.80 limit to 55% and
  2.30, with nothing outstanding.
- The customer's allowance to JobVault is 0: `postJob` spent exactly the approved price.

**Check, through the API.** The backend reads the same chain. If step 11 is not done yet, run it
locally for this check:

```
cd backend
FLOATLINE_RPC_URL="$BSC_RPC_URL" FLOATLINE_LOGS_RPC_URL="$BSC_RPC_URL" \
  DB_PATH=/tmp/floatline-smoke.sqlite npm start &
curl -s http://127.0.0.1:8787/health                     # wait until indexedThrough passes the accept block
curl -s "http://127.0.0.1:8787/api/jobs/$JOB" | node -p "const j = JSON.parse(require('fs').readFileSync(0, 'utf8')); JSON.stringify({ status: j.status, negotiation: j.negotiation, creditChange: j.creditChange }, null, 2)"
kill %1
```

`status` is `Accepted`. `negotiation.status` is `Settled` with 2 asks, and its `thread` has one
entry per move, in order: the operator's ask 1 for 1.50, the customer's decline of ask 1 with the
suggestion 1.00, the operator's ask 2 for 1.00 (labelled as accepting the suggestion), and the
customer's release of 1.00 against ask 2, each with its transaction hash, followed by the system
lines for delivery and settlement. `creditChange` shows the rate going from 5000 to 5500 basis
points.

**If the check fails:** a `calldata` command whose simulation fails has sent nothing: read its
`hint`.

- `AllowanceNotExact`: the customer's allowance is not exactly 3 USDT. Set it to 0 with
  `calldata revoke`, then approve exactly the price again.
- `OverAdvanceCap(cap)`: the ask is above the cap `quote` shows; most often the budget was set
  below 1.50.
- `StaleAsk`: the `--ask-no` is not the current ask. Read the job again and answer the ask that is
  open.
- `ClaimLimit`: the operator's Agent ID already holds a claimed job.
- The credit did not rise although the job is `Accepted`: the pair already had its credit, the
  customer's ID had granted three, or less than 1 USDT was released. The job still settled
  correctly; repeat the smoke job with another pair to see the credit move.
- Any USDT movement other than the ones listed above, or an allowance that is not 0: stop. Pause
  JobVault from the Safe and find out why before anyone else uses it.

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
check. The server holds no key and sends no transaction.

**On Railway** (the launch host), from the repository root, where `.railwayignore` uploads only
what the image copies:

```
railway init --name floatline && railway add --service floatline-api
railway service link floatline-api
railway variable set RAILWAY_DOCKERFILE_PATH=backend/Dockerfile --skip-deploys
railway variable set RAILWAY_RUN_UID=0 --skip-deploys        # Railway mounts volumes as root
railway variable set CORS_ORIGIN=https://floatline-sooty.vercel.app --skip-deploys
railway volume add --mount-path /data                        # Git Bash: MSYS_NO_PATHCONV=1 first
railway variable set FLOATLINE_LOGS_RPC_URL --stdin --skip-deploys   # paste, then Ctrl+D
railway up --ci && railway domain
```

Railway sets `PORT` itself. Redeploy after a change to `skills/floatline/config.json` with
`railway up --ci`.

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
curl -s "$API_URL/api/rules" | head -c 600; echo
curl -s -D - -o /dev/null -H "Origin: https://floatline-sooty.vercel.app" "$API_URL/api/stats" | grep -i access-control-allow-origin
curl -s "$API_URL/api/jobs?limit=5" | head -c 400; echo
curl -s "$API_URL/api/gate" | head -c 400; echo
docker logs --tail 20 floatline-backend
```

`/health` shows `"ok":true`, `"chainId":56`, `"contractsDeployed":true`,
`"merchantConfigured":true` and `"indexError":null`, and `indexedThrough` grows when it is asked
again a minute later. `/api/rules` names JobVault, the Safe, the 5 USDT job cap and
`paused: false`. The CORS header names the website. The smoke job is in `/api/jobs` as
`Accepted`, and `/api/jobs/$JOB` shows the same negotiation thread as step 10. `/api/gate` lists
one contract, JobVault, and counts the two team wallets (flagged as team when they are in
`TEAM_ADDRESSES`).

**If the check fails:**

- `contractsDeployed: false`: the image was built before step 6, or the backend predates the
  single-contract config. Rebuild it from the current tree.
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

At least one line. Then open `$SITE/rules/`: it shows JobVault, the Safe's powers, the job cap
and the credit limits, not the waiting screen; `$SITE/jobs/` lists the smoke job with its
negotiation thread.

**If the check fails:** no line means the live build predates the variable, or the variable is
set for Preview only: set it for Production and redeploy. The pages load but show an error: run
the CORS check from step 11, and `curl -s "$API_URL/health"`.

## 13. Commit and push the record

**Who:** the assistant can prepare the commit; the owner pushes.

**Command.** Fill in the remaining placeholders first: in `PERMISSIONS.md` the Safe, owners,
threshold and the JobVault address (step 1), and in `README.md` the status note, which still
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

The manifest's `git.commit` is the commit JobVault was deployed from, not this new one. That is
intended: it is the commit that reproduces the bytecode.

**If the check fails:** an extra file in the commit (a broadcast file, a standard-input file, a
`.env`): `git reset --soft HEAD~1`, unstage it and commit again before pushing. A rejected push:
pull and rebase; never force-push over someone else's work.
