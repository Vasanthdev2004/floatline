// The Safe's setup steps from the mainnet runbook (README), in order, and the pieces the two
// setup scripts share. safe-batches.mjs turns the steps into Transaction Builder files and
// check-deployment.mjs reads the chain back against the same numbers, so the two cannot drift.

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
} from 'viem';
import { VAULT_ABI, POOL_ABI, REGISTRY_ABI } from '../src/abi.mjs';

export const BSC_CHAIN_ID = 56;
export const BSC_USDT = getAddress('0x55d398326f99059fF775485246999027B3197955');
export const AGENT_ID_REGISTRY = getAddress('0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F');
export const ZERO = '0x0000000000000000000000000000000000000000';

// The runbook's numbers, in 18-decimal USDT.
export const MAX_TOTAL_EXPOSURE = parseUnits('100', 18);
export const MAX_ADVANCE = parseUnits('2', 18);
export const MAX_JOB_PAYMENT = parseUnits('5', 18);
// FloatPool.HARD_MAX_TOTAL_EXPOSURE. The pool can never have more than this lent out or lost,
// so seed above it would only sit idle. The chain's own value is used when there is an RPC;
// this copy covers a run without one.
export const HARD_MAX_TOTAL_EXPOSURE = parseUnits('100', 18);

// The calls the Safe sends. src/abi.mjs is read-only on purpose, so these are written out here;
// check-batches-local.mjs compares every selector with the compiled contracts.
export const VAULT_SETUP_ABI = parseAbi([
  'function wireFloatPool(address pool)',
  'function setMaxJobPayment(uint256 value)',
  'function setPaused(bool value)',
]);
export const POOL_SETUP_ABI = parseAbi([
  'function wireJobVault(address vault)',
  'function setCaps(uint256 _maxTotalExposure, uint256 _maxAdvance)',
  'function grantAdvanceEligibleCustomer(address account)',
  'function setPaused(bool value)',
  'function deposit(uint256 assets, address receiver) returns (uint256 shares)',
]);
export const USDT_SETUP_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);

// Views the checks read that src/abi.mjs does not list.
const SHARED_VIEWS = parseAbi(['function asset() view returns (address)', 'function registry() view returns (address)']);
export const VAULT_READ_ABI = [...VAULT_ABI, ...SHARED_VIEWS];
export const POOL_READ_ABI = [
  ...POOL_ABI,
  ...SHARED_VIEWS,
  ...parseAbi([
    'function agentIdOf(address account) view returns (uint256)',
    'function allowedDepositor(address account) view returns (bool)',
    'function sharesOf(address account) view returns (uint256)',
  ]),
];
export const USDT_READ_ABI = parseAbi([
  'function balanceOf(address owner) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);
export { REGISTRY_ABI };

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

export function customerList(value, { required = true } = {}) {
  if (!value) {
    if (required) throw new Refusal('--customers is required: the pilot customer wallets, comma separated');
    return [];
  }
  const list = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((v) => address('customers', v));
  if (list.length === 0) throw new Refusal('--customers is empty');
  const seen = new Set();
  for (const c of list) {
    if (seen.has(c)) throw new Refusal(`--customers lists ${c} twice`);
    seen.add(c);
  }
  return list;
}

/// The seed as 18-decimal USDT units. Only a plain decimal amount is accepted, never wei, so
/// "60" can only mean 60 USDT.
export function seedAmount(value, { required = true } = {}) {
  if (value === undefined) {
    if (required) throw new Refusal('--seed is required: the USDT amount the Safe deposits, such as 60');
    return null;
  }
  if (!/^\d+(\.\d{1,18})?$/.test(value)) throw new Refusal(`--seed ${value}: give a plain USDT amount such as 60 or 60.5`);
  const wei = parseUnits(value, 18);
  if (wei === 0n) throw new Refusal('--seed must be more than 0');
  return wei;
}

/// Mainnet always uses the real USDT and Agent ID registry. Another token or registry is taken
/// only for a test chain, so a typo can never point a mainnet batch at the wrong token.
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

/// The runbook's Safe transactions. Batch A wires the two contracts, sets the caps and approves
/// the customers. Batch B lifts the pool's pause (it blocks deposits), seeds the pool with an
/// approval of exactly the seed, and opens the vault last, so no job can be funded and nothing
/// borrowed until the pool holds its seed.
export function setupSteps({ safe, vault, pool, usdt: token, customers, seed }) {
  const a = [
    step('JobVault', vault, VAULT_SETUP_ABI, 'wireFloatPool', [pool]),
    step('FloatPool', pool, POOL_SETUP_ABI, 'wireJobVault', [vault]),
    step('FloatPool', pool, POOL_SETUP_ABI, 'setCaps', [MAX_TOTAL_EXPOSURE, MAX_ADVANCE]),
    step('JobVault', vault, VAULT_SETUP_ABI, 'setMaxJobPayment', [MAX_JOB_PAYMENT]),
    ...customers.map((c) => step('FloatPool', pool, POOL_SETUP_ABI, 'grantAdvanceEligibleCustomer', [c])),
  ];
  const b = [
    step('FloatPool', pool, POOL_SETUP_ABI, 'setPaused', [false]),
    step('USDT', token, USDT_SETUP_ABI, 'approve', [pool, seed]),
    step('FloatPool', pool, POOL_SETUP_ABI, 'deposit', [seed, safe]),
    step('JobVault', vault, VAULT_SETUP_ABI, 'setPaused', [false]),
  ];
  return { a, b };
}

function step(contract, to, abi, functionName, args) {
  return { contract, to, abi, functionName, args, data: encodeFunctionData({ abi, functionName, args }) };
}

/// Reads a transaction from a batch file back into a step, by its target and calldata. Returns
/// null for a target or call that is not part of the setup.
export function decodeStep({ to, data }, { vault, pool, usdt: token }) {
  const known = [
    ['JobVault', vault, VAULT_SETUP_ABI],
    ['FloatPool', pool, POOL_SETUP_ABI],
    ['USDT', token, USDT_SETUP_ABI],
  ].find(([, addr]) => same(addr, to));
  if (!known) return null;
  const [contract, addr, abi] = known;
  try {
    const { functionName, args } = decodeFunctionData({ abi, data });
    return { contract, to: addr, abi, functionName, args: [...(args ?? [])], data };
  } catch {
    return null;
  }
}

/// Every approve must be to the pool for exactly the seed, there must be one, and the deposit
/// after it must spend it all into the Safe's own shares, so the Safe ends with no allowance.
export function approvalProblems(steps, { pool, safe, seed }) {
  const problems = [];
  const approves = steps.map((s, i) => [s, i]).filter(([s]) => s.functionName === 'approve');
  const deposits = steps.map((s, i) => [s, i]).filter(([s]) => s.functionName === 'deposit');
  for (const [s, i] of approves) {
    const [spender, amount] = s.args;
    if (!same(spender, pool)) problems.push(`transaction ${i + 1}: approve is to ${spender}, not the FloatPool ${pool}`);
    if (amount === maxUint256) problems.push(`transaction ${i + 1}: approve is unlimited (max uint256); it must be exactly the seed, ${usdt(seed)}`);
    else if (amount !== seed) problems.push(`transaction ${i + 1}: approve is for ${usdt(amount)}, not exactly the seed, ${usdt(seed)}`);
  }
  if (deposits.length > 0 || approves.length > 0) {
    if (approves.length !== 1) problems.push(`expected exactly one approve, found ${approves.length}`);
    if (deposits.length !== 1) problems.push(`expected exactly one deposit, found ${deposits.length}`);
    for (const [s, i] of deposits) {
      const [assets, receiver] = s.args;
      if (assets !== seed) problems.push(`transaction ${i + 1}: deposit is for ${usdt(assets)}, not the seed, ${usdt(seed)}`);
      if (!same(receiver, safe)) problems.push(`transaction ${i + 1}: deposit shares go to ${receiver}, not the Safe ${safe}`);
      if (approves.length === 1 && approves[0][1] > i) problems.push(`transaction ${i + 1}: deposit comes before the approve`);
    }
  }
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
