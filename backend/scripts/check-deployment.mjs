// Reads a Floatline deployment back from the chain and prints a PASS / FAIL table against the
// mainnet runbook (README). Exits 1 on any FAIL, so it can gate the next Safe batch.
//
//   npm run check:deployment -- --vault 0x.. --pool 0x.. --safe 0x.. --customers 0x..,0x.. --seed 60
//                               [--stage deployed|wired|seeded|live] [--rpc-env BSC_RPC_URL]
//                               [--expect-cap-raise]
//
// Stages, in runbook order (default live):
//   deployed  straight after Deploy.s.sol: both paused, unwired and uncapped, the Safe as admin
//   wired     after batch A: wired both ways, caps set, customers approved, both still paused
//   seeded    the pool unpaused and holding the seed, the vault still paused
//   live      after batch B: both unpaused
//
// The RPC URL comes from BSC_RPC_URL, or the variable --rpc-env names. --rpc takes a local
// node's URL only (an anvil fork, say), so a keyed URL never lands in shell history. It only
// reads; it never sends a transaction.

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
  Checks,
  ZERO,
  MAX_TOTAL_EXPOSURE,
  MAX_ADVANCE,
  MAX_JOB_PAYMENT,
  VAULT_READ_ABI,
  POOL_READ_ABI,
  USDT_READ_ABI,
  REGISTRY_ABI,
} from './setup-plan.mjs';

const OPTIONS = {
  vault: { type: 'string' },
  pool: { type: 'string' },
  safe: { type: 'string' },
  customers: { type: 'string' },
  seed: { type: 'string' },
  stage: { type: 'string' },
  'rpc-env': { type: 'string' },
  rpc: { type: 'string' },
  'expect-cap-raise': { type: 'boolean' },
  // A test chain only (check-batches-local.mjs). On chain 56 USDT and the registry are fixed.
  'chain-id': { type: 'string' },
  usdt: { type: 'string' },
  registry: { type: 'string' },
  help: { type: 'boolean' },
};

const STAGES = ['deployed', 'wired', 'seeded', 'live'];
const STAGE_NOTE = {
  deployed: 'straight after the deploy script',
  wired: 'after batch A',
  seeded: 'pool seeded, vault still paused',
  live: 'after batch B',
};

const USAGE = `Usage: npm run check:deployment -- --vault 0x.. --pool 0x.. --safe 0x.. --customers 0x..,0x.. --seed 60
         [--stage ${STAGES.join('|')}] [--rpc-env BSC_RPC_URL] [--expect-cap-raise]`;

function rpcSource(args) {
  if (args.rpc) {
    let url;
    try {
      url = new URL(args.rpc);
    } catch {
      throw new Refusal(`--rpc ${args.rpc} is not a URL`);
    }
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Refusal('--rpc takes a local node only, such as http://127.0.0.1:8545. Put a remote RPC URL in BSC_RPC_URL instead.');
    }
    return { url: args.rpc, source: args.rpc };
  }
  return rpcFromEnv(args['rpc-env'] ?? 'BSC_RPC_URL', { required: true });
}

async function main() {
  const args = readArgs(OPTIONS);
  if (args.help) return console.log(USAGE);
  const stage = args.stage ?? 'live';
  const at = STAGES.indexOf(stage);
  if (at < 0) throw new Refusal(`--stage ${stage}: use one of ${STAGES.join(', ')}`);
  const wired = at >= STAGES.indexOf('wired');
  const seeded = at >= STAGES.indexOf('seeded');
  const live = at >= STAGES.indexOf('live');

  const target = chainTarget(args);
  const vault = address('vault', args.vault);
  const pool = address('pool', args.pool);
  const safe = address('safe', args.safe);
  const customers = customerList(args.customers, { required: wired });
  const seed = seedAmount(args.seed, { required: seeded });
  const rpc = rpcSource(args);
  const client = readClient(rpc.url);

  const read = (a, abi, functionName, fnArgs = []) => client.readContract({ address: a, abi, functionName, args: fnArgs });
  const v = (fn, fnArgs) => read(vault, VAULT_READ_ABI, fn, fnArgs);
  const p = (fn, fnArgs) => read(pool, POOL_READ_ABI, fn, fnArgs);
  const r = new Checks();

  console.log(`Floatline deployment check, stage "${stage}" (${STAGE_NOTE[stage]})`);
  console.log(`  chain ${target.chainId}, RPC from ${rpc.source}`);
  console.log(`  Safe ${safe}, JobVault ${vault}, FloatPool ${pool}\n`);

  // Chain, code, token and registry: the addresses are the right contracts on the right chain.
  await r.equal('chain id', target.chainId, () => client.getChainId());
  for (const [label, a] of [['the Safe', safe], ['JobVault', vault], ['FloatPool', pool]]) {
    await r.check(`${label} has code`, {
      expected: 'contract',
      read: async () => ((await client.getCode({ address: a })) ?? '0x') !== '0x',
      ok: (x) => x,
      show: (x) => (x ? 'contract' : 'no code'),
    });
  }
  for (const [label, get] of [['JobVault', v], ['FloatPool', p]]) {
    await r.equal(`${label}.asset()`, target.usdt, () => get('asset'));
    await r.equal(`${label}.registry()`, target.registry, () => get('registry'));
  }

  // Control: the Safe is admin of both, and no handoff to anyone else is under way.
  for (const [label, get] of [['JobVault', v], ['FloatPool', p]]) {
    await r.equal(`${label}.admin()`, safe, () => get('admin'));
    await r.equal(`${label}.pendingAdmin()`, ZERO, () => get('pendingAdmin'));
  }

  // Wiring, both ways. It can be set only once, so before batch A both must still be unset.
  await r.equal('JobVault.floatPool()', wired ? pool : ZERO, () => v('floatPool'));
  await r.equal('FloatPool.jobVault()', wired ? vault : ZERO, () => p('jobVault'));

  // Caps, and no raise waiting out its 2-day delay unless one is expected.
  await r.equal('FloatPool.maxTotalExposure()', wired ? MAX_TOTAL_EXPOSURE : 0n, () => p('maxTotalExposure'), usdt);
  await r.equal('FloatPool.maxAdvance()', wired ? MAX_ADVANCE : 0n, () => p('maxAdvance'), usdt);
  await r.equal('JobVault.maxJobPayment()', wired ? MAX_JOB_PAYMENT : 0n, () => v('maxJobPayment'), usdt);
  const expectRaise = Boolean(args['expect-cap-raise']);
  await r.check('FloatPool queued cap raise', {
    expected: expectRaise ? 'one queued' : 'none queued',
    read: async () => ({
      at: await p('capRaiseExecutableAt'),
      exposure: await p('pendingMaxTotalExposure'),
      advance: await p('pendingMaxAdvance'),
    }),
    ok: (q) => (q.at !== 0n) === expectRaise,
    show: (q) =>
      q.at === 0n
        ? 'none queued'
        : `${usdt(q.exposure)} / ${usdt(q.advance)}, executable ${new Date(Number(q.at) * 1000).toISOString()}`,
  });
  await r.equal('FloatPool.allowedDepositor(the Safe)', true, () => p('allowedDepositor', [safe]));

  // Customers: each holds an Agent ID now, and once batch A has run, that ID is approved.
  for (const c of customers) {
    await r.check(`${c} holds an Agent ID`, {
      expected: 'balance > 0 and a handle',
      read: async () => ({
        balance: await read(target.registry, REGISTRY_ABI, 'balanceOf', [c]),
        handle: await read(target.registry, REGISTRY_ABI, 'handleOf', [c]),
      }),
      ok: (x) => x.balance > 0n && x.handle.length > 0,
      show: (x) => `balance ${x.balance}, handle "${x.handle}"`,
    });
    if (!wired) continue;
    // The pool keys approval by Agent ID, which it derives from the registry itself.
    await r.check(`${c} advance-eligible`, {
      expected: 'true',
      read: async () => {
        const agentId = await p('agentIdOf', [c]);
        return agentId === 0n ? null : p('advanceEligibleCustomer', [agentId]);
      },
      ok: (x) => x === true,
      show: (x) => (x === null ? 'no Agent ID' : String(x)),
    });
  }

  // Pauses: the pool opens first (its pause blocks deposits), the vault last.
  await r.equal('FloatPool.paused()', !seeded, () => p('paused'));
  await r.equal('JobVault.paused()', !live, () => v('paused'));

  // The seed: in the pool, and the exact approval fully spent.
  if (seeded) {
    await r.check('FloatPool.totalAssets()', { expected: `at least ${usdt(seed)}`, read: () => p('totalAssets'), ok: (x) => x >= seed, show: usdt });
    await r.check('FloatPool.sharesOf(the Safe)', { expected: 'more than 0', read: () => p('sharesOf', [safe]), ok: (x) => x > 0n });
    await r.equal('USDT.allowance(the Safe, FloatPool)', 0n, () => read(target.usdt, USDT_READ_ABI, 'allowance', [safe, pool]), usdt);
  } else {
    // A paused pool takes no deposit, so before seeding it must hold none.
    await r.equal('FloatPool.totalShares()', 0n, () => p('totalShares'));
    if (seed !== null) {
      await r.check('Safe USDT balance (batch B needs it)', {
        expected: `at least ${usdt(seed)}`,
        read: () => read(target.usdt, USDT_READ_ABI, 'balanceOf', [safe]),
        ok: (x) => x >= seed,
        show: usdt,
        warnOnly: true,
      });
    }
  }

  r.print();
  const total = r.rows.length;
  const warn = r.warned.length ? `, ${r.warned.length} WARN` : '';
  if (r.failed.length) {
    console.log(`\n${r.failed.length} of ${total} checks FAIL${warn}.`);
    process.exit(1);
  }
  console.log(`\nAll ${total - r.warned.length} checks PASS${warn}.`);
}

runMain(main);
