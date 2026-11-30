// Writes the Safe's two setup batches (README, "Mainnet runbook", steps 4 to 9) as Safe{Wallet}
// Transaction Builder files, and prints every transaction so the signers can compare it with
// what the Safe app shows them before they sign.
//
//   npm run safe:batches -- --safe 0x.. --vault 0x.. --pool 0x.. --customers 0x..,0x.. --seed 60
//                           [--rpc-env BSC_RPC_URL] [--out safe-batches] [--verify]
//
//   batch-a.json  vault.wireFloatPool(pool), pool.wireJobVault(vault), pool.setCaps(100, 2),
//                 vault.setMaxJobPayment(5), pool.grantAdvanceEligibleCustomer(each customer)
//   batch-b.json  pool.setPaused(false), usdt.approve(pool, exactly the seed),
//                 pool.deposit(seed, safe), vault.setPaused(false)
//
// With an RPC URL in BSC_RPC_URL (or the variable --rpc-env names) it first reads the chain and
// refuses on any mismatch: the Safe and both contracts must have code, both contracts must be
// on USDT and the Agent ID registry with the Safe as admin, and every customer must hold an
// Agent ID. On chain 56 it refuses to run without one unless --offline (drafts only); on a test
// chain it says so and checks only what it can offline. --verify checks batch
// files already in --out against what this would write, for a second signer.
//
// It writes files only. Nothing is signed or sent here: each batch is loaded into the Safe app,
// checked against the printed list, simulated and signed there by the owners.

import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  Refusal,
  runMain,
  readArgs,
  address,
  customerList,
  seedAmount,
  chainTarget,
  rpcFromEnv,
  readClient,
  usdt,
  same,
  setupSteps,
  decodeStep,
  approvalProblems,
  describeStep,
  batchFile,
  txBuilderChecksum,
  Checks,
  ZERO,
  BSC_CHAIN_ID,
  HARD_MAX_TOTAL_EXPOSURE,
  MAX_TOTAL_EXPOSURE,
  MAX_ADVANCE,
  MAX_JOB_PAYMENT,
  VAULT_READ_ABI,
  POOL_READ_ABI,
  USDT_READ_ABI,
  REGISTRY_ABI,
} from './setup-plan.mjs';

const OPTIONS = {
  safe: { type: 'string' },
  vault: { type: 'string' },
  pool: { type: 'string' },
  customers: { type: 'string' },
  seed: { type: 'string' },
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

const USAGE = `Usage: npm run safe:batches -- --safe 0x.. --vault 0x.. --pool 0x.. --customers 0x..,0x.. --seed 60
         [--rpc-env BSC_RPC_URL] [--out safe-batches] [--verify] [--offline]`;

async function main() {
  const args = readArgs(OPTIONS);
  if (args.help) return console.log(USAGE);
  const target = chainTarget(args);
  const safe = address('safe', args.safe);
  const vault = address('vault', args.vault);
  const pool = address('pool', args.pool);
  const customers = customerList(args.customers);
  const seed = seedAmount(args.seed);
  const outDir = resolve(args.out ?? 'safe-batches');

  const roles = [
    ['--safe', safe],
    ['--vault', vault],
    ['--pool', pool],
    ['USDT', target.usdt],
    ['the registry', target.registry],
  ];
  for (const [i, [la, a]] of roles.entries()) {
    for (const [lb, b] of roles.slice(i + 1)) if (a === b) throw new Refusal(`${la} and ${lb} are the same address, ${a}`);
  }
  for (const c of customers) {
    const clash = roles.slice(1).find(([, a]) => a === c);
    if (clash) throw new Refusal(`customer ${c} is ${clash[0]}, not a customer wallet`);
  }
  if (seed > HARD_MAX_TOTAL_EXPOSURE) {
    throw new Refusal(`--seed ${usdt(seed)} is above the pool's hard ceiling of ${usdt(HARD_MAX_TOTAL_EXPOSURE)} (FloatPool.HARD_MAX_TOTAL_EXPOSURE); the pool could never lend the rest`);
  }

  const names = { [safe]: 'the Safe', [vault]: 'JobVault', [pool]: 'FloatPool', [target.usdt]: 'USDT' };
  customers.forEach((c, i) => (names[c] = `customer ${i + 1}`));

  // The default variable is used when it is set; a variable named with --rpc-env must be set.
  const rpcEnv = args['rpc-env'] ?? 'BSC_RPC_URL';
  const rpc = rpcFromEnv(rpcEnv, { required: args['rpc-env'] !== undefined });
  if (rpc) {
    await preflight({ client: readClient(rpc.url), source: rpc.source, target, safe, vault, pool, customers, seed, names });
  } else if (target.chainId === BSC_CHAIN_ID && !args.offline) {
    // On BSC itself the files are what the Safe signs, so they are written only after the chain
    // checks have passed. --offline is for drafting, and says so.
    throw new Refusal(`${rpcEnv} is not set, so nothing could be checked on chain 56. Set it and run again, or pass --offline to write drafts that must not be signed before a run with the RPC`);
  } else {
    console.log(`No RPC: ${rpcEnv} is not set, so nothing was checked on chain. These files are drafts: run again with`);
    console.log('the RPC before anyone signs. The chain checks catch a wrong address or a customer with no Agent ID.');
  }

  const steps = setupSteps({ safe, vault, pool, usdt: target.usdt, customers, seed });
  const problems = approvalProblems(steps.b, { pool, safe, seed });
  if (problems.length) throw new Refusal(problems.join('; '));

  const createdAt = Date.now();
  const n = customers.length;
  const batches = [
    {
      file: 'batch-a.json',
      title: `Batch A: wire, cap, approve ${n} customer${n === 1 ? '' : 's'} (run first)`,
      steps: steps.a,
      name: 'Floatline setup A: wire, caps, customers',
      description:
        `Floatline setup, batch A of 2 (run first). JobVault.wireFloatPool, FloatPool.wireJobVault, ` +
        `FloatPool.setCaps(${usdt(MAX_TOTAL_EXPOSURE)}, ${usdt(MAX_ADVANCE)}), JobVault.setMaxJobPayment(${usdt(MAX_JOB_PAYMENT)}), ` +
        `FloatPool.grantAdvanceEligibleCustomer for ${n} customer${n === 1 ? '' : 's'}.`,
    },
    {
      file: 'batch-b.json',
      title: `Batch B: seed the pool with ${usdt(seed)} and open (run after batch A checks PASS)`,
      steps: steps.b,
      name: 'Floatline setup B: seed and open',
      description:
        `Floatline setup, batch B of 2 (run after batch A). FloatPool.setPaused(false), ` +
        `USDT.approve(FloatPool, exactly ${usdt(seed)}), FloatPool.deposit(${usdt(seed)}, the Safe), JobVault.setPaused(false).`,
    },
  ];
  for (const b of batches) b.json = batchFile({ chainId: target.chainId, safe, name: b.name, description: b.description, steps: b.steps, createdAt });

  console.log(`\nFloatline Safe setup for chain ${target.chainId}. Safe ${safe}`);
  for (const b of batches) printBatch(b, join(outDir, b.file), names, args.verify);

  if (args.verify) {
    const found = verifyFiles(outDir, batches, { chainId: target.chainId, safe, vault, pool, usdt: target.usdt, seed, names });
    if (found.length) throw new Refusal(`the files in ${outDir} do not match:\n  - ${found.join('\n  - ')}`);
    console.log(`\nVerified: both files in ${outDir} hold exactly the transactions listed above.`);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  for (const b of batches) writeFileSync(join(outDir, b.file), `${JSON.stringify(b.json, null, 2)}\n`);

  const extra = target.chainId === BSC_CHAIN_ID ? '' : ` --chain-id ${target.chainId} --usdt ${target.usdt} --registry ${target.registry}`;
  const check = `npm run check:deployment -- --vault ${vault} --pool ${pool} --safe ${safe} --customers ${customers.join(',')} --seed ${args.seed}${extra}`;
  console.log(`
Wrote ${join(outDir, 'batch-a.json')} and ${join(outDir, 'batch-b.json')}.

For each file in turn: Safe{Wallet} > Apps > Transaction Builder, drop the file in, and check
every row against the list above: target, method, arguments and data. Simulate, then sign.
  1. batch-a.json, then: ${check} --stage wired
  2. batch-b.json, then: ${check} --stage live
The Safe must hold ${usdt(seed)} before batch B. A second signer can check the files with the
same flags plus --verify.`);
}

/// Reads the chain before anything is written, and refuses on any FAIL. WARN rows are printed
/// but do not stop the files: they describe state that can still change before batch B.
async function preflight({ client, source, target, safe, vault, pool, customers, seed, names }) {
  const read = (a, abi, functionName, args = []) => client.readContract({ address: a, abi, functionName, args });
  const hasCode = async (a) => ((await client.getCode({ address: a })) ?? '0x') !== '0x';
  const r = new Checks();

  await r.equal('chain id', target.chainId, () => client.getChainId());
  for (const [label, a] of [['the Safe', safe], ['JobVault', vault], ['FloatPool', pool]]) {
    await r.check(`${label} has code`, { expected: 'contract', read: () => hasCode(a), ok: (v) => v, show: (v) => (v ? 'contract' : 'no code') });
  }
  for (const [label, a, abi] of [['JobVault', vault, VAULT_READ_ABI], ['FloatPool', pool, POOL_READ_ABI]]) {
    await r.equal(`${label}.asset()`, target.usdt, () => read(a, abi, 'asset'));
    await r.equal(`${label}.registry()`, target.registry, () => read(a, abi, 'registry'));
    await r.equal(`${label}.admin()`, safe, () => read(a, abi, 'admin'));
    await r.equal(`${label}.pendingAdmin()`, ZERO, () => read(a, abi, 'pendingAdmin'));
  }
  // Wired already is fine only if wired to each other; batch A would then revert, noted below.
  const wiredPool = await r.check('JobVault.floatPool()', {
    expected: 'unset, or the FloatPool',
    read: () => read(vault, VAULT_READ_ABI, 'floatPool'),
    ok: (v) => same(v, ZERO) || same(v, pool),
  });
  await r.check('FloatPool.jobVault()', {
    expected: 'unset, or the JobVault',
    read: () => read(pool, POOL_READ_ABI, 'jobVault'),
    ok: (v) => same(v, ZERO) || same(v, vault),
  });
  await r.check('FloatPool.HARD_MAX_TOTAL_EXPOSURE()', {
    expected: `at least the seed, ${usdt(seed)}`,
    read: () => read(pool, POOL_READ_ABI, 'HARD_MAX_TOTAL_EXPOSURE'),
    ok: (v) => seed <= v,
    show: usdt,
  });
  // grantAdvanceEligibleCustomer reverts for a wallet with no balance or an empty handle.
  for (const c of customers) {
    const id = await r.check(`${c} holds an Agent ID`, {
      expected: 'balance > 0 and a handle',
      read: async () => ({
        balance: await read(target.registry, REGISTRY_ABI, 'balanceOf', [c]),
        handle: await read(target.registry, REGISTRY_ABI, 'handleOf', [c]),
      }),
      ok: (v) => v.balance > 0n && v.handle.length > 0,
      show: (v) => `balance ${v.balance}, handle "${v.handle}"`,
    });
    if (id?.handle) names[c] = `${names[c]}, handle "${id.handle}"`;
  }

  await r.check('Safe USDT balance (batch B needs it)', {
    expected: `at least ${usdt(seed)}`,
    read: () => read(target.usdt, USDT_READ_ABI, 'balanceOf', [safe]),
    ok: (v) => v >= seed,
    show: usdt,
    warnOnly: true,
  });
  await r.check('FloatPool caps', {
    expected: `unset, or ${usdt(MAX_TOTAL_EXPOSURE)} / ${usdt(MAX_ADVANCE)}`,
    read: async () => [await read(pool, POOL_READ_ABI, 'maxTotalExposure'), await read(pool, POOL_READ_ABI, 'maxAdvance')],
    // Caps already set lower would make setCaps queue a 2-day raise instead of applying it.
    ok: ([e, a]) => (e === 0n && a === 0n) || (e === MAX_TOTAL_EXPOSURE && a === MAX_ADVANCE),
    show: ([e, a]) => `${usdt(e)} / ${usdt(a)}`,
  });
  for (const [label, a, abi] of [['JobVault', vault, VAULT_READ_ABI], ['FloatPool', pool, POOL_READ_ABI]]) {
    await r.check(`${label}.paused()`, { expected: 'true', read: () => read(a, abi, 'paused'), ok: (v) => v === true, warnOnly: true });
  }

  console.log(`\nOn-chain checks (RPC from ${source}):`);
  r.print();
  if (r.failed.length) {
    throw new Refusal(`${r.failed.length} on-chain check${r.failed.length === 1 ? '' : 's'} failed, so no file was written. Check the addresses and the deployment.`);
  }
  if (same(wiredPool ?? ZERO, pool)) {
    console.log('\nNote: JobVault is already wired to this FloatPool, so batch A has run. Do not submit batch A again: it would revert.');
  }
  if (r.warned.length) console.log(`\n${r.warned.length} warning${r.warned.length === 1 ? '' : 's'} above; read them before batch B.`);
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

/// Compares batch files someone else wrote with what this script would write for the same
/// flags: same chain, same Safe, same targets and calldata in the same order, a checksum the
/// Safe app accepts, and no approve other than exactly the seed.
function verifyFiles(outDir, batches, ctx) {
  const problems = [];
  for (const batch of batches) {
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
    if (txs.length !== batch.steps.length) p(`${txs.length} transactions, expected ${batch.steps.length}`);
    const decoded = [];
    txs.forEach((tx, i) => {
      const want = batch.steps[i];
      if (tx.value !== '0') p(`transaction ${i + 1} sends value ${JSON.stringify(tx.value)}; every setup call sends "0"`);
      if (!tx.data || tx.data === '0x') return p(`transaction ${i + 1} has no calldata in "data", so it cannot be checked`);
      const s = decodeStep(tx, ctx);
      if (!s) return p(`transaction ${i + 1} (to ${tx.to}) is not a Floatline setup call`);
      decoded.push(s);
      if (!want || !same(want.to, tx.to) || !same(want.data, tx.data)) {
        p(`transaction ${i + 1} is ${s.contract}.${describeStep(s, ctx.names)}, expected ${want ? `${want.contract}.${describeStep(want, ctx.names)}` : 'nothing'}`);
      }
    });
    for (const m of approvalProblems(decoded, ctx)) p(m);
  }
  return problems;
}

runMain(main);
