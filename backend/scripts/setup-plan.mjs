// The Safe's setup steps from the mainnet runbook (docs/MAINNET.md), in order, and the pieces the
// setup scripts share. safe-batches.mjs turns the steps into Transaction Builder files and
// check-deployment.mjs reads the chain back against the same numbers, so the two cannot drift.
//
// There is one contract, JobVault. It deploys paused with no job cap, and the Safe sends it two
// transactions, in this order:
//
//   1. setMaxJobPayment(5e18)   the launch job cap, 5 USDT
//   2. setPaused(false)         open the vault; the contract refuses this until step 1 has run
//
// Nothing else: no seed, no deposit, no approval, no customer list and no wiring.

import { parseArgs } from 'node:util';
import {
  createPublicClient,
  http,
  parseAbi,
  encodeFunctionData,
  decodeFunctionData,
  getAddress,
  isAddress,
  parseUnits,
  formatUnits,
  keccak256,
  toBytes,
  maxUint256,
  toFunctionSelector,
} from 'viem';

export const BSC_CHAIN_ID = 56;
export const BSC_USDT = getAddress('0x55d398326f99059fF775485246999027B3197955');
export const AGENT_ID_REGISTRY = getAddress('0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F');
export const ZERO = '0x0000000000000000000000000000000000000000';

// The runbook's one number, in 18-decimal USDT: the launch job cap.
export const MAX_JOB_PAYMENT = parseUnits('5', 18);

// The calls the Safe sends. Written out here rather than taken from src/abi.mjs, so the setup
// scripts do not change when the API's ABI does; check-batches-local.mjs compares every selector
// with the compiled contract.
export const VAULT_SETUP_ABI = parseAbi(['function setMaxJobPayment(uint256 value)', 'function setPaused(bool value)']);

// The views the checks read.
export const VAULT_READ_ABI = parseAbi([
  'function asset() view returns (address)',
  'function registry() view returns (address)',
  'function admin() view returns (address)',
  'function pendingAdmin() view returns (address)',
  'function paused() view returns (bool)',
  'function maxJobPayment() view returns (uint256)',
  'function totalEscrowed() view returns (uint256)',
  'function totalOutstanding() view returns (uint256)',
  'function agentIdOf(address account) view returns (uint256)',
  'function MIN_JOB_PAYMENT() view returns (uint256)',
  'function MAX_JOB_PAYMENT() view returns (uint256)',
  'function MAX_ASKS() view returns (uint8)',
  'function MIN_RELEASE_BPS() view returns (uint16)',
  'function MAX_CREDITS_GRANTED() view returns (uint32)',
  'function CAP_BPS() view returns (uint16)',
  'function STARTER_LIMIT() view returns (uint256)',
  'function MAX_ID_LIMIT() view returns (uint256)',
]);
export const USDT_READ_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
export const REGISTRY_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function handleOf(address owner) view returns (string)',
]);

// The ERC-20 approve selector. The Safe plan approves nothing, so a file that holds one is refused.
export const APPROVE_SELECTOR = toFunctionSelector('function approve(address spender, uint256 amount)');

// The constants that pin JobVault down as the contract this repository builds. A different value
// means the address is something else, such as a JobVault from the retired two-contract design.
export const VAULT_RULES = [
  ['MIN_JOB_PAYMENT', parseUnits('2', 18)],
  ['MAX_JOB_PAYMENT', parseUnits('20', 18)],
  ['MAX_ASKS', 3],
  ['MIN_RELEASE_BPS', 2500],
  ['MAX_CREDITS_GRANTED', 3],
  ['CAP_BPS', 8500],
  ['STARTER_LIMIT', parseUnits('1.8', 18)],
  ['MAX_ID_LIMIT', parseUnits('10', 18)],
];

// Flags from the retired two-contract setup. Refused by name, so an old command line fails with
// the reason instead of a bare "unknown option".
const RETIRED_FLAGS = {
  pool: 'FloatPool is gone',
  customers: 'there is no advance-eligible customer list any more',
  seed: 'nothing is seeded any more',
  'expect-cap-raise': 'there are no pool caps any more',
};

/// Something the script will not do, with the reason. Printed without a stack trace.
export class Refusal extends Error {}

export function runMain(main) {
  main().catch((err) => {
    if (err instanceof Refusal) console.error(`\nRefused: ${err.message}`);
    else console.error(err.shortMessage ?? err.stack ?? err);
    process.exit(1);
  });
}

/// Reads --flags. Unknown flags are an error, so a typo never quietly drops a check.
export function readArgs(options, argv = process.argv.slice(2)) {
  for (const a of argv) {
    const name = /^--([^=]+)/.exec(a)?.[1];
    if (name && RETIRED_FLAGS[name]) {
      throw new Refusal(
        `--${name}: ${RETIRED_FLAGS[name]}. There is one contract, JobVault, and the Safe sends it two transactions: ` +
          'setMaxJobPayment(5 USDT), then setPaused(false). Drop the flag.',
      );
    }
  }
  try {
    return parseArgs({ args: argv, options, strict: true, allowPositionals: false }).values;
  } catch (err) {
    throw new Refusal(err.message);
  }
}

export function address(label, value) {
  if (!value) throw new Refusal(`--${label} is required`);
  // isAddress checks the checksum of a mixed-case address, so a mistyped one is caught here.
  if (!isAddress(value)) throw new Refusal(`--${label} ${value} is not an address, or its checksum is wrong`);
  const a = getAddress(value);
  if (a === ZERO) throw new Refusal(`--${label} is the zero address`);
  return a;
}

/// Mainnet always uses the real USDT and Agent ID registry. Another token or registry is taken
/// only for a test chain, so a typo can never point a mainnet file at the wrong token.
export function chainTarget(args) {
  const chainId = args['chain-id'] === undefined ? BSC_CHAIN_ID : Number(args['chain-id']);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Refusal(`--chain-id ${args['chain-id']} is not a chain id`);
  if (chainId === BSC_CHAIN_ID) {
    if (args.usdt && address('usdt', args.usdt) !== BSC_USDT) throw new Refusal(`--usdt cannot be changed on BSC: USDT is ${BSC_USDT}`);
    if (args.registry && address('registry', args.registry) !== AGENT_ID_REGISTRY) {
      throw new Refusal(`--registry cannot be changed on BSC: the Agent ID registry is ${AGENT_ID_REGISTRY}`);
    }
    return { chainId, usdt: BSC_USDT, registry: AGENT_ID_REGISTRY };
  }
  return { chainId, usdt: address('usdt', args.usdt), registry: address('registry', args.registry) };
}

/// The Safe, the vault, USDT and the registry must be four different addresses.
export function distinctRoles(roles) {
  for (const [i, [la, a]] of roles.entries()) {
    for (const [lb, b] of roles.slice(i + 1)) if (a === b) throw new Refusal(`${la} and ${lb} are the same address, ${a}`);
  }
}

/// The RPC URL from the environment. URLs are never taken from a file, and a remote one never
/// from the command line, so a keyed URL stays out of the repo and out of shell history.
export function rpcFromEnv(name, { required }) {
  const url = process.env[name]?.trim();
  if (!url) {
    if (required) throw new Refusal(`${name} is not set. Put the RPC URL in that environment variable.`);
    return null;
  }
  return { url, source: `$${name}` };
}

export function readClient(url) {
  return createPublicClient({ transport: http(url, { retryCount: 2, timeout: 20_000 }) });
}

export const usdt = (wei) => `${formatUnits(wei, 18)} USDT`;
export const same = (a, b) => (typeof a === 'string' && typeof b === 'string' ? a.toLowerCase() === b.toLowerCase() : a === b);
export const errorText = (err) => String(err?.shortMessage ?? err?.message ?? err).split('\n')[0].slice(0, 120);

/// The runbook's Safe transactions, in order. Each is its own Transaction Builder file, so the
/// cap can be read back from the chain before the vault opens.
export function setupSteps({ vault }) {
  return [
    {
      file: '1-setMaxJobPayment.json',
      name: 'Floatline setup 1 of 2: job cap',
      title: `Transaction 1 of 2: set the job cap to ${usdt(MAX_JOB_PAYMENT)} (send first)`,
      description: `Floatline setup, transaction 1 of 2. JobVault.setMaxJobPayment(${MAX_JOB_PAYMENT}), the ${usdt(MAX_JOB_PAYMENT)} launch job cap. The vault stays paused.`,
      stage: 'capped',
      steps: [step('JobVault', vault, VAULT_SETUP_ABI, 'setMaxJobPayment', [MAX_JOB_PAYMENT])],
    },
    {
      file: '2-setPaused-false.json',
      name: 'Floatline setup 2 of 2: open',
      title: 'Transaction 2 of 2: open the vault (send after the check of transaction 1 passes)',
      description: 'Floatline setup, transaction 2 of 2. JobVault.setPaused(false): the vault takes jobs from here on. The contract refuses it while no job cap is set.',
      stage: 'live',
      steps: [step('JobVault', vault, VAULT_SETUP_ABI, 'setPaused', [false])],
    },
  ];
}

function step(contract, to, abi, functionName, args) {
  return { contract, to, abi, functionName, args, data: encodeFunctionData({ abi, functionName, args }) };
}

/// Reads a transaction from a batch file back into a step, by its target and calldata. Returns
/// null for a target or call that is not part of the setup.
export function decodeStep({ to, data }, { vault }) {
  if (!same(to, vault)) return null;
  try {
    const { functionName, args } = decodeFunctionData({ abi: VAULT_SETUP_ABI, data });
    return { contract: 'JobVault', to: getAddress(to), abi: VAULT_SETUP_ABI, functionName, args: [...(args ?? [])], data };
  } catch {
    return null;
  }
}

/// What no setup transaction may ever be: an approve (the Safe approves nothing), a call to
/// anything but the vault, or a transfer of value. `txs` are raw {to, value, data} entries.
export function planProblems(txs, { vault }) {
  const problems = [];
  txs.forEach((tx, i) => {
    const n = `transaction ${i + 1}`;
    const data = String(tx?.data ?? '');
    if (data.slice(0, 10).toLowerCase() === APPROVE_SELECTOR) {
      let what = 'an approve';
      try {
        const [, amount] = decodeFunctionData({ abi: parseAbi(['function approve(address spender, uint256 amount)']), data }).args;
        what = amount === maxUint256 ? 'an unlimited approve (max uint256)' : `an approve of ${usdt(amount)}`;
      } catch {}
      problems.push(`${n} is ${what} to ${tx?.to}; the Safe plan approves nothing`);
    }
    if (!same(tx?.to ?? '', vault)) problems.push(`${n} is to ${tx?.to}, not the JobVault ${vault}`);
    if (String(tx?.value ?? '0') !== '0') problems.push(`${n} sends value ${JSON.stringify(tx?.value)}; every setup call sends "0"`);
  });
  return problems;
}

/// One call as the signers will read it: method(name: value, ...), amounts also in USDT and
/// known addresses named.
export function describeStep(s, names = {}) {
  const fn = s.abi.find((x) => x.type === 'function' && x.name === s.functionName && x.inputs.length === s.args.length);
  const args = fn.inputs.map((input, i) => {
    const v = s.args[i];
    if (input.type === 'uint256') return `${input.name}: ${v === maxUint256 ? 'max uint256 (unlimited)' : `${v} (${usdt(v)})`}`;
    if (input.type === 'address') {
      const name = names[getAddress(v)];
      return `${input.name}: ${getAddress(v)}${name ? ` (${name})` : ''}`;
    }
    return `${input.name}: ${v}`;
  });
  return `${s.functionName}(${args.join(', ')})`;
}

/// The checks every stage shares: the right chain, code at the Safe and the vault, the vault on
/// USDT and the Agent ID registry, its constants the ones this repository builds, and the Safe its
/// admin with no handoff under way.
export async function identityChecks(r, client, { target, safe, vault }) {
  const read = (functionName, args = []) => client.readContract({ address: vault, abi: VAULT_READ_ABI, functionName, args });
  await r.equal('chain id', target.chainId, () => client.getChainId());
  for (const [label, a] of [['the Safe', safe], ['JobVault', vault]]) {
    await r.check(`${label} has code`, {
      expected: 'contract',
      read: async () => ((await client.getCode({ address: a })) ?? '0x') !== '0x',
      ok: (x) => x,
      show: (x) => (x ? 'contract' : 'no code'),
    });
  }
  await r.equal('JobVault.asset()', target.usdt, () => read('asset'));
  await r.equal('JobVault.registry()', target.registry, () => read('registry'));
  await r.check('JobVault rules (constants)', {
    expected: `${VAULT_RULES.length} constants as in contracts/src/JobVault.sol`,
    read: async () => Promise.all(VAULT_RULES.map(async ([k]) => [k, await read(k)])),
    ok: (got) => got.every(([, v], i) => BigInt(v) === BigInt(VAULT_RULES[i][1])),
    show: (got) => {
      const off = got.filter(([, v], i) => BigInt(v) !== BigInt(VAULT_RULES[i][1]));
      return off.length ? `different: ${off.map(([k, v]) => `${k} ${v}`).join(', ')}` : 'as expected';
    },
  });
  await r.equal('JobVault.admin()', safe, () => read('admin'));
  await r.equal('JobVault.pendingAdmin()', ZERO, () => read('pendingAdmin'));
}

// ── Safe{Wallet} Transaction Builder files ──
//
// The format is the one the app exports and imports, checked against its source
// (safe-global/safe-react-apps, apps/tx-builder 1.19.0: src/typings/models.ts,
// src/store/transactionLibraryContext.tsx, src/lib/checksum.ts). Each transaction carries its
// calldata in `data`, with contractMethod and contractInputsValues null: when `data` is set the
// app sends exactly those bytes and ignores the method fields, so there is one thing to check.

export function batchFile({ chainId, safe, name, description, steps, createdAt = Date.now() }) {
  const file = {
    version: '1.0',
    chainId: String(chainId),
    createdAt,
    meta: { name, description, createdFromSafeAddress: safe, createdFromOwnerAddress: '' },
    transactions: steps.map((s) => ({ to: s.to, value: '0', data: s.data, contractMethod: null, contractInputsValues: null })),
  };
  file.meta.checksum = txBuilderChecksum(file);
  return file;
}

/// The app's checksum: keccak256 of a key-sorted serialisation of the file with meta.name set to
/// null and meta.checksum left out. On import the app warns that a file "was modified since it
/// was generated" when this does not match.
export function txBuilderChecksum(file) {
  const { checksum, ...meta } = file.meta;
  return rawTxBuilderChecksum({ ...file, meta });
}

/// The same hash without dropping meta.checksum, as the app's addChecksum computes it. Exposed
/// so check-batches-local.mjs can run the app's own test vector through it.
export function rawTxBuilderChecksum(file) {
  return keccak256(toBytes(serialize({ ...file, meta: { ...file.meta, name: null } })));
}

const nullForUndefined = (_, v) => (v === undefined ? null : v);

// A line-for-line port of serializeJSONObject in the app's src/lib/checksum.ts, trailing commas
// included, because the hash is over this exact string.
function serialize(json) {
  if (Array.isArray(json)) return `[${json.map((el) => serialize(el)).join(',')}]`;
  if (typeof json === 'object' && json !== null) {
    const keys = Object.keys(json).sort();
    let acc = `{${JSON.stringify(keys, nullForUndefined)}`;
    for (const key of keys) acc += `${serialize(json[key])},`;
    return `${acc}}`;
  }
  return `${JSON.stringify(json, nullForUndefined)}`;
}

// ── PASS / FAIL table ──

/// A read that throws is a FAIL with the reason, never a crash, so one bad getter cannot hide
/// the rest of the table. WARN rows are shown but do not fail the run.
export class Checks {
  rows = [];

  async check(name, { expected, read, ok, show = String, warnOnly = false }) {
    let actual;
    try {
      actual = await read();
    } catch (err) {
      this.rows.push({ name, expected, actual: `read failed: ${errorText(err)}`, result: 'FAIL' });
      return undefined;
    }
    const pass = ok(actual);
    this.rows.push({ name, expected, actual: show(actual), result: pass ? 'PASS' : warnOnly ? 'WARN' : 'FAIL' });
    return actual;
  }

  equal(name, value, read, show = String) {
    return this.check(name, { expected: show(value), read, ok: (v) => same(v, value), show });
  }

  get failed() {
    return this.rows.filter((r) => r.result === 'FAIL');
  }

  get warned() {
    return this.rows.filter((r) => r.result === 'WARN');
  }

  print(log = console.log) {
    const cols = [
      ['name', 'Check'],
      ['expected', 'Expected'],
      ['actual', 'Actual'],
      ['result', 'Result'],
    ];
    const width = Object.fromEntries(cols.map(([k, h]) => [k, Math.max(h.length, ...this.rows.map((r) => String(r[k]).length))]));
    const line = (r) => cols.map(([k], i) => (i === cols.length - 1 ? String(r[k]) : String(r[k]).padEnd(width[k]))).join('  ');
    log(`  ${line(Object.fromEntries(cols.map(([k, h]) => [k, h])))}`);
    for (const r of this.rows) log(`  ${line(r)}`);
  }
}
