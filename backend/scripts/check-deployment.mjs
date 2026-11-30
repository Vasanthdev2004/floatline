// Reads a Floatline deployment back from the chain and prints a PASS / FAIL table against the
// mainnet runbook (docs/MAINNET.md). Exits 1 on any FAIL, so it can gate the next Safe
// transaction.
//
//   npm run check:deployment -- --vault 0x.. --safe 0x.. [--stage deployed|capped|live]
//                               [--rpc-env BSC_RPC_URL]
//
// Stages, in runbook order (default live):
//   deployed  straight after Deploy.s.sol: paused, no job cap, the Safe as admin
//   capped    after Safe transaction 1: the job cap is 5 USDT, still paused
//   live      after Safe transaction 2: the job cap is 5 USDT and the vault is open
//
// At every stage it also checks the chain, code at the Safe and the vault, the vault's token,
// registry and constants, that no admin handoff is under way, that the vault holds at least what
// its books say is in escrow, and that the Safe has no USDT allowance to the vault (the Safe plan
// approves nothing).
//
// The RPC URL comes from BSC_RPC_URL, or the variable --rpc-env names. --rpc takes a local
// node's URL only (an anvil fork, say), so a keyed URL never lands in shell history. It only
// reads; it never sends a transaction.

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
  identityChecks,
  Checks,
  MAX_JOB_PAYMENT,
  VAULT_READ_ABI,
  USDT_READ_ABI,
} from './setup-plan.mjs';

const OPTIONS = {
  vault: { type: 'string' },
  safe: { type: 'string' },
  stage: { type: 'string' },
  'rpc-env': { type: 'string' },
  rpc: { type: 'string' },
  // A test chain only (check-batches-local.mjs). On chain 56 USDT and the registry are fixed.
  'chain-id': { type: 'string' },
  usdt: { type: 'string' },
  registry: { type: 'string' },
  help: { type: 'boolean' },
};

const STAGES = ['deployed', 'capped', 'live'];
const STAGE_NOTE = {
  deployed: 'straight after the deploy script',
  capped: 'after Safe transaction 1, setMaxJobPayment',
  live: 'after Safe transaction 2, setPaused(false)',
};

const USAGE = `Usage: npm run check:deployment -- --vault 0x.. --safe 0x..
         [--stage ${STAGES.join('|')}] [--rpc-env BSC_RPC_URL]`;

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
  const capped = at >= STAGES.indexOf('capped');
  const live = at >= STAGES.indexOf('live');

  const target = chainTarget(args);
  const vault = address('vault', args.vault);
  const safe = address('safe', args.safe);
  distinctRoles([
    ['--safe', safe],
    ['--vault', vault],
    ['USDT', target.usdt],
    ['the registry', target.registry],
  ]);
  const rpc = rpcSource(args);
  const client = readClient(rpc.url);

  const v = (fn, fnArgs = []) => client.readContract({ address: vault, abi: VAULT_READ_ABI, functionName: fn, args: fnArgs });
  const token = (fn, fnArgs) => client.readContract({ address: target.usdt, abi: USDT_READ_ABI, functionName: fn, args: fnArgs });
  const r = new Checks();

  console.log(`Floatline deployment check, stage "${stage}" (${STAGE_NOTE[stage]})`);
  console.log(`  chain ${target.chainId}, RPC from ${rpc.source}`);
  console.log(`  Safe ${safe}, JobVault ${vault}\n`);

  // Chain, code, token, registry, constants and control: the address is the right contract on
  // the right chain, and the Safe alone controls it.
  await identityChecks(r, client, { target, safe, vault });

  // The two Safe transactions, in order: the cap first, then the pause lifted.
  await r.equal('JobVault.maxJobPayment()', capped ? MAX_JOB_PAYMENT : 0n, () => v('maxJobPayment'), usdt);
  await r.equal('JobVault.paused()', !live, () => v('paused'));

  // The books: the vault holds at least what is in escrow (anyone can send it tokens, so the
  // balance may be higher, never lower), and nothing is escrowed before the vault has opened.
  await r.check('USDT.balanceOf(JobVault) >= totalEscrowed()', {
    expected: live ? 'balance at least the escrow' : 'balance at least the escrow, escrow 0',
    read: async () => ({ balance: await token('balanceOf', [vault]), escrowed: await v('totalEscrowed') }),
    ok: (x) => x.balance >= x.escrowed && (live || x.escrowed === 0n),
    show: (x) => `${usdt(x.balance)} held, ${usdt(x.escrowed)} escrowed`,
  });
  // The Safe plan approves nothing, so any allowance from the Safe to the vault is a mistake.
  await r.equal('USDT.allowance(the Safe, JobVault)', 0n, () => token('allowance', [safe, vault]), usdt);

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
