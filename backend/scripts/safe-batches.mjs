// Writes the Safe's two setup transactions (docs/MAINNET.md, steps 7 to 9) as Safe{Wallet}
// Transaction Builder files, and prints every transaction so the signers can compare it with
// what the Safe app shows them before they sign.
//
//   npm run safe:batches -- --safe 0x.. --vault 0x.. [--rpc-env BSC_RPC_URL] [--out safe-batches]
//                           [--verify] [--offline]
//
//   1-setMaxJobPayment.json   vault.setMaxJobPayment(5000000000000000000), the 5 USDT job cap
//   2-setPaused-false.json    vault.setPaused(false), which opens the vault
//
// There is one contract, JobVault, and nothing else to set: no seed, no deposit, no approval, no
// customer list and no wiring. The Safe approves nothing, and a file that holds an approve is
// refused.
//
// With an RPC URL in BSC_RPC_URL (or the variable --rpc-env names) it first reads the chain and
// refuses on any mismatch: the Safe and the vault must have code, the vault must be on USDT and
// the Agent ID registry, carry this repository's constants, have the Safe as admin with no
// handoff under way, and have no job cap other than 5 USDT. On chain 56 it refuses to run
// without one unless --offline (drafts only); on a test chain it says so and checks only what it
// can offline. --verify checks files already in --out against what this would write, for a
// second signer.
//
// It writes files only. Nothing is signed or sent here: each file is loaded into the Safe app,
// checked against the printed list, simulated and signed there by the owners.

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  Refusal,
  runMain,
  readArgs,
  address,
  chainTarget,
  distinctRoles,
  rpcFromEnv,
  readClient,
  usdt,
  same,
  setupSteps,
  decodeStep,
  planProblems,
  describeStep,
  identityChecks,
  batchFile,
  txBuilderChecksum,
  Checks,
  BSC_CHAIN_ID,
  MAX_JOB_PAYMENT,
  VAULT_READ_ABI,
  USDT_READ_ABI,
} from './setup-plan.mjs';

const OPTIONS = {
  safe: { type: 'string' },
  vault: { type: 'string' },
  'rpc-env': { type: 'string' },
  out: { type: 'string' },
  verify: { type: 'boolean' },
  offline: { type: 'boolean' },
  // A test chain only (check-batches-local.mjs). On chain 56 USDT and the registry are fixed.
  'chain-id': { type: 'string' },
  usdt: { type: 'string' },
  registry: { type: 'string' },
  help: { type: 'boolean' },
};

const USAGE = `Usage: npm run safe:batches -- --safe 0x.. --vault 0x..
         [--rpc-env BSC_RPC_URL] [--out safe-batches] [--verify] [--offline]`;

async function main() {
  const args = readArgs(OPTIONS);
  if (args.help) return console.log(USAGE);
  const target = chainTarget(args);
  const safe = address('safe', args.safe);
  const vault = address('vault', args.vault);
  const outDir = resolve(args.out ?? 'safe-batches');
  distinctRoles([
    ['--safe', safe],
    ['--vault', vault],
    ['USDT', target.usdt],
    ['the registry', target.registry],
  ]);

  const names = { [safe]: 'the Safe', [vault]: 'JobVault', [target.usdt]: 'USDT' };

  // The default variable is used when it is set; a variable named with --rpc-env must be set.
  const rpcEnv = args['rpc-env'] ?? 'BSC_RPC_URL';
  const rpc = rpcFromEnv(rpcEnv, { required: args['rpc-env'] !== undefined });
  if (rpc) {
    await preflight({ client: readClient(rpc.url), source: rpc.source, target, safe, vault });
  } else if (target.chainId === BSC_CHAIN_ID && !args.offline) {
    // On BSC itself the files are what the Safe signs, so they are written only after the chain
    // checks have passed. --offline is for drafting, and says so.
    throw new Refusal(`${rpcEnv} is not set, so nothing could be checked on chain 56. Set it and run again, or pass --offline to write drafts that must not be signed before a run with the RPC`);
  } else {
    console.log(`No RPC: ${rpcEnv} is not set, so nothing was checked on chain. These files are drafts: run again with`);
    console.log('the RPC before anyone signs. The chain checks catch a wrong address or a vault the Safe does not control.');
  }

  const plan = setupSteps({ vault });
  const problems = planProblems(
    plan.flatMap((b) => b.steps.map((s) => ({ to: s.to, value: '0', data: s.data }))),
    { vault },
  );
  if (problems.length) throw new Refusal(problems.join('; '));

  const createdAt = Date.now();
  for (const b of plan) b.json = batchFile({ chainId: target.chainId, safe, name: b.name, description: b.description, steps: b.steps, createdAt });

  console.log(`\nFloatline Safe setup for chain ${target.chainId}. Safe ${safe}, JobVault ${vault}`);
  for (const b of plan) printBatch(b, join(outDir, b.file), names, args.verify);

  if (args.verify) {
    const found = verifyFiles(outDir, plan, { chainId: target.chainId, safe, vault, names });
    if (found.length) throw new Refusal(`the files in ${outDir} do not match:\n  - ${found.join('\n  - ')}`);
    console.log(`\nVerified: both files in ${outDir} hold exactly the transactions listed above.`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  for (const b of plan) writeFileSync(join(outDir, b.file), `${JSON.stringify(b.json, null, 2)}\n`);

  const extra = target.chainId === BSC_CHAIN_ID ? '' : ` --chain-id ${target.chainId} --usdt ${target.usdt} --registry ${target.registry}`;
  const check = `npm run check:deployment -- --vault ${vault} --safe ${safe}${extra}`;
  console.log(`
Wrote ${plan.map((b) => join(outDir, b.file)).join(' and ')}.

For each file in turn: Safe{Wallet} > Apps > Transaction Builder, drop the file in, and check
the row against the list above: target, method, arguments and data. Simulate, then sign.
  1. ${plan[0].file}, then: ${check} --stage ${plan[0].stage}
  2. ${plan[1].file}, then: ${check} --stage ${plan[1].stage}
Send them in this order: the vault refuses to open (CapNotSet) until the job cap is set. A second
signer can check the files with the same flags plus --verify.`);
}

/// Reads the chain before anything is written, and refuses on any FAIL. WARN rows are printed
/// but do not stop the files.
async function preflight({ client, source, target, safe, vault }) {
  const read = (functionName, args = []) => client.readContract({ address: vault, abi: VAULT_READ_ABI, functionName, args });
  const r = new Checks();

  await identityChecks(r, client, { target, safe, vault });
  // Set already is fine only at the runbook's value; transaction 1 then changes nothing.
  const cap = await r.check('JobVault.maxJobPayment()', {
    expected: `unset (0), or ${usdt(MAX_JOB_PAYMENT)}`,
    read: () => read('maxJobPayment'),
    ok: (v) => v === 0n || v === MAX_JOB_PAYMENT,
    show: usdt,
  });
  const paused = await r.check('JobVault.paused()', { expected: 'true', read: () => read('paused'), ok: (v) => v === true, warnOnly: true });
  // The plan approves nothing; an allowance from the Safe to the vault is a stray approval.
  await r.equal('USDT.allowance(the Safe, JobVault)', 0n, () => client.readContract({ address: target.usdt, abi: USDT_READ_ABI, functionName: 'allowance', args: [safe, vault] }), usdt);

  console.log(`\nOn-chain checks (RPC from ${source}):`);
  r.print();
  if (r.failed.length) {
    throw new Refusal(`${r.failed.length} on-chain check${r.failed.length === 1 ? '' : 's'} failed, so no file was written. Check the addresses and the deployment.`);
  }
  if (cap === MAX_JOB_PAYMENT) console.log(`\nNote: the job cap is already ${usdt(MAX_JOB_PAYMENT)}, so transaction 1 has run. Sending it again changes nothing.`);
  if (paused === false) console.log('\nNote: the vault is already open, so transaction 2 has run. Do not send it again; check with --stage live.');
  if (r.warned.length) console.log(`\n${r.warned.length} warning${r.warned.length === 1 ? '' : 's'} above; read them before signing.`);
}

function printBatch(batch, path, names, verifying) {
  console.log(`\n${batch.title}`);
  console.log(`  ${verifying ? 'expected in' : 'file'} ${path}`);
  if (!verifying) console.log(`  Transaction Builder checksum ${batch.json.meta.checksum}`);
  batch.steps.forEach((s, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. to ${s.to} (${s.contract}), value 0`);
    console.log(`      ${describeStep(s, names)}`);
    console.log(`      data ${s.data}`);
  });
}

/// Compares files someone else wrote with what this script would write for the same flags: same
/// chain, same Safe, the same target and calldata in the same order, a checksum the Safe app
/// accepts, and no approve, no other target and no value anywhere.
function verifyFiles(outDir, plan, ctx) {
  const problems = [];
  for (const batch of plan) {
    const p = (m) => problems.push(`${batch.file}: ${m}`);
    const path = join(outDir, batch.file);
    if (!existsSync(path)) {
      p('not found');
      continue;
    }
    let file;
    try {
      file = JSON.parse(readFileSync(path, 'utf8'));
    } catch (err) {
      p(`not JSON (${err.message})`);
      continue;
    }
    if (file.version !== '1.0') p(`version is ${JSON.stringify(file.version)}, expected "1.0"`);
    if (file.chainId !== String(ctx.chainId)) p(`chainId is ${JSON.stringify(file.chainId)}, expected "${ctx.chainId}"`);
    if (!same(file.meta?.createdFromSafeAddress ?? '', ctx.safe)) p(`made for Safe ${file.meta?.createdFromSafeAddress}, expected ${ctx.safe}`);
    if (!file.meta?.checksum || txBuilderChecksum(file) !== file.meta.checksum) {
      p('its checksum does not match its contents; the Safe app would warn that it was modified');
    }
    const txs = Array.isArray(file.transactions) ? file.transactions : [];
    for (const m of planProblems(txs, ctx)) p(m);
    if (txs.length !== batch.steps.length) p(`${txs.length} transactions, expected ${batch.steps.length}`);
    txs.forEach((tx, i) => {
      const want = batch.steps[i];
      if (!tx.data || tx.data === '0x') return p(`transaction ${i + 1} has no calldata in "data", so it cannot be checked`);
      const s = decodeStep(tx, ctx);
      if (!s) return p(`transaction ${i + 1} (to ${tx.to}) is not a Floatline setup call`);
      if (!want || !same(want.to, tx.to) || !same(want.data, tx.data)) {
        p(`transaction ${i + 1} is ${s.contract}.${describeStep(s, ctx.names)}, expected ${want ? `${want.contract}.${describeStep(want, ctx.names)}` : 'nothing'}`);
      }
    });
  }
  return problems;
}

runMain(main);
