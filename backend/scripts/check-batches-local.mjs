// Proves safe-batches.mjs and check-deployment.mjs on a local chain. It deploys the contracts
// with mock USDT and a mock Agent ID registry, gives a contract account the Safe's role, writes
// the two batches, sends every transaction in them as that Safe, and runs check-deployment at
// each stage. It also feeds the batch writer inputs it must refuse, tampers with a written file,
// and breaks a cap on purpose, and expects each of those to fail.
//
//   npm run check:batches        # needs `forge build` in ../contracts, and anvil
//
// Nothing here touches a real network. The chain runs on port 8575 (CHECK_ANVIL_PORT) and is
// stopped when the script exits, however it exits.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseUnits, getAddress, toHex, toFunctionSelector, encodeFunctionData, parseAbi, maxUint256 } from 'viem';
import {
  VAULT_SETUP_ABI,
  POOL_SETUP_ABI,
  USDT_SETUP_ABI,
  VAULT_READ_ABI,
  POOL_READ_ABI,
  USDT_READ_ABI,
  REGISTRY_ABI,
  MAX_TOTAL_EXPOSURE,
  MAX_ADVANCE,
  txBuilderChecksum,
  rawTxBuilderChecksum,
  decodeStep,
} from './setup-plan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', '..', 'contracts', 'out');
const PORT = Number(process.env.CHECK_ANVIL_PORT || 8575);
const RPC = `http://127.0.0.1:${PORT}`;
const RPC_ENV = 'FLOATLINE_LOCAL_RPC';
const CHAIN = { id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
// Any address works; this one is easy to spot in the output.
const SAFE = getAddress('0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe');
// A second contract account that is not the admin, to pass as a wrong --safe.
const NOT_THE_SAFE = getAddress('0xbadbadbadbadbadbadbadbadbadbadbadbadbad0');
const SEED = '60';
const u = (s) => parseUnits(s, 18);

const pub = createPublicClient({ chain: CHAIN, transport: http(RPC), pollingInterval: 50 });
const wallet = createWalletClient({ chain: CHAIN, transport: http(RPC) });
const rpc = (method, params = []) => pub.request({ method, params });

let failures = 0;
let total = 0;
function expect(cond, what) {
  total++;
  if (!cond) failures++;
  console.log(`${cond ? 'ok    ' : 'FAILED'}  ${what}`);
  return cond;
}

function findAnvil() {
  if (process.env.ANVIL) return process.env.ANVIL;
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  return existsSync(local) ? local : 'anvil';
}
function artifact(name) {
  const path = join(OUT, `${name}.sol`, `${name}.json`);
  if (!existsSync(path)) throw new Error(`missing ${path}; run "forge build" in contracts/ first`);
  return JSON.parse(readFileSync(path, 'utf8'));
}
async function deploy(name, args, from) {
  const a = artifact(name);
  const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode.object, args, account: from });
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`deploying ${name} reverted`);
  return getAddress(r.contractAddress);
}

/// Runs one of the two scripts as a reviewer would, with the RPC URL in an environment variable,
/// and shows its output indented.
function run(script, args) {
  const r = spawnSync(process.execPath, [join(here, script), ...args], {
    cwd: resolve(here, '..'),
    // A BSC URL in the reviewer's own environment never reaches the scripts under test.
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'BSC_RPC_URL')), [RPC_ENV]: RPC },
    encoding: 'utf8',
  });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  console.log(out.trimEnd().split('\n').map((l) => `    | ${l}`).join('\n'));
  return { code: r.status, out };
}
const failRow = (out, name) => out.split('\n').some((l) => l.includes(name) && /\bFAIL\s*$/.test(l));

/// Sends one transaction from a batch file exactly as written, from the impersonated Safe.
async function sendAsSafe(tx) {
  try {
    const hash = await rpc('eth_sendTransaction', [{ from: SAFE, to: tx.to, data: tx.data, value: toHex(BigInt(tx.value)) }]);
    return (await pub.waitForTransactionReceipt({ hash })).status === 'success';
  } catch (err) {
    console.log(`    | reverted: ${err.shortMessage ?? err.message}`);
    return false;
  }
}

/// The shape the Transaction Builder imports (src/typings/models.ts), and its import rule that
/// every value is a string (validateTransactionsInBatch).
function formatProblems(file, chainId) {
  const problems = [];
  const keys = (o) => Object.keys(o ?? {}).sort().join(',');
  if (keys(file) !== 'chainId,createdAt,meta,transactions,version') problems.push(`top-level keys ${keys(file)}`);
  if (file.version !== '1.0') problems.push('version');
  if (file.chainId !== String(chainId)) problems.push('chainId');
  if (typeof file.createdAt !== 'number') problems.push('createdAt');
  if (keys(file.meta) !== 'checksum,createdFromOwnerAddress,createdFromSafeAddress,description,name') problems.push(`meta keys ${keys(file.meta)}`);
  if (file.meta.createdFromSafeAddress !== SAFE) problems.push('createdFromSafeAddress');
  if (txBuilderChecksum(file) !== file.meta.checksum) problems.push('checksum');
  for (const [i, tx] of file.transactions.entries()) {
    if (keys(tx) !== 'contractInputsValues,contractMethod,data,to,value') problems.push(`tx ${i + 1} keys ${keys(tx)}`);
    if (tx.value !== '0') problems.push(`tx ${i + 1} value`);
    if (!/^0x[0-9a-f]{8,}$/.test(tx.data)) problems.push(`tx ${i + 1} data`);
    if (tx.to !== getAddress(tx.to)) problems.push(`tx ${i + 1} to is not checksummed`);
    if (tx.contractMethod !== null || tx.contractInputsValues !== null) problems.push(`tx ${i + 1} method fields`);
  }
  return problems;
}

// The Transaction Builder's own checksum test (src/lib/checksum.test.js): this input must hash
// to this value, or the Safe app would call our files modified.
const APP_VECTOR = {
  version: '1.0',
  chainId: '4',
  createdAt: 1646321521061,
  meta: {
    name: 'test batch file',
    txBuilderVersion: '1.4.0',
    checksum: '',
    createdFromSafeAddress: '0xDF8a1Ce35c9a6ACE153B4e0767942f1E2291a1Aa',
    createdFromOwnerAddress: '0x49d4450977E2c95362C13D3a31a09311E0Ea26A6',
  },
  transactions: [
    {
      to: '0x49d4450977E2c95362C13D3a31a09311E0Ea26A6',
      value: '0',
      contractMethod: { inputs: [{ internalType: 'address', name: 'paramAddress', type: 'address' }], name: 'testAddress', payable: false },
      contractInputsValues: { paramAddress: '0x49d4450977E2c95362C13D3a31a09311E0Ea26A6' },
    },
    {
      to: '0x49d4450977E2c95362C13D3a31a09311E0Ea26A6',
      value: '0',
      contractMethod: { inputs: [{ internalType: 'bool', name: 'paramBool', type: 'bool' }], name: 'testBool', payable: false },
      contractInputsValues: { paramAddress: '', paramBool: 'false' },
    },
    {
      to: '0x49d4450977E2c95362C13D3a31a09311E0Ea26A6',
      value: '2000000000000000000',
      data: '0x42f4579000000000000000000000000049d4450977e2c95362c13d3a31a09311e0ea26a6',
    },
  ],
};
const APP_VECTOR_CHECKSUM = '0x4ecbfd364aa6759983915644e73f8bd411e85a2dc306f252a387c2728c4db64c';

async function portInUse() {
  try {
    await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', signal: AbortSignal.timeout(500) });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  console.log('Offline\n');
  expect(rawTxBuilderChecksum(APP_VECTOR) === APP_VECTOR_CHECKSUM, "checksum code matches the Transaction Builder's own test vector");

  // Every selector the scripts send or read must exist in the compiled contracts.
  const missing = [];
  for (const [name, abi] of [
    ['JobVault', [...VAULT_SETUP_ABI, ...VAULT_READ_ABI]],
    ['FloatPool', [...POOL_SETUP_ABI, ...POOL_READ_ABI]],
    ['MockUSDT', [...USDT_SETUP_ABI, ...USDT_READ_ABI]],
    ['MockRegistry', REGISTRY_ABI],
  ]) {
    const ids = new Set(Object.values(artifact(name).methodIdentifiers));
    for (const fn of abi.filter((x) => x.type === 'function')) if (!ids.has(toFunctionSelector(fn).slice(2))) missing.push(`${name}.${fn.name}`);
  }
  expect(missing.length === 0, `every function the scripts encode or read is in the compiled contracts${missing.length ? `; missing: ${missing.join(', ')}` : ''}`);

  if (await portInUse()) throw new Error(`something already answers on ${RPC}; set CHECK_ANVIL_PORT to a free port`);
  const anvil = spawn(findAnvil(), ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
  anvil.on('error', (err) => {
    console.error(`could not start anvil: ${err.message}`);
    process.exit(1);
  });
  process.on('exit', () => anvil.kill());
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(1));
  for (let i = 0; ; i++) {
    try {
      await pub.getChainId();
      break;
    } catch {
      if (i > 100) throw new Error('anvil did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), 'floatline-batches-'));
  process.on('exit', () => {
    if (failures === 0) rmSync(tmp, { recursive: true, force: true });
    else console.log(`\nBatch files kept in ${tmp}`);
  });

  // ── A fresh deployment, the way Deploy.s.sol leaves it: paused, the Safe as admin ──
  const [deployer, custA, custB, stranger] = (await wallet.getAddresses()).map((a) => getAddress(a));
  const usdt = await deploy('MockUSDT', [], deployer);
  const registry = await deploy('MockRegistry', [], deployer);
  const vault = await deploy('JobVault', [usdt, registry, SAFE], deployer);
  const pool = await deploy('FloatPool', [usdt, registry, SAFE], deployer);
  const write = async (address, abi, functionName, args) =>
    pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address, abi, functionName, args, account: deployer }) });
  const mocks = parseAbi(['function setHandle(address account, string handle)', 'function mint(address to, uint256 amount)']);
  await write(registry, mocks, 'setHandle', [custA, 'harborlane']);
  await write(registry, mocks, 'setHandle', [custB, 'maplequay']); // the stranger has no Agent ID
  await write(usdt, mocks, 'mint', [SAFE, u(SEED)]);
  // The Safe is a contract on mainnet; any code makes the "has code" checks see one here.
  await rpc('anvil_setCode', [SAFE, '0x00']);
  await rpc('anvil_setCode', [NOT_THE_SAFE, '0x00']);
  await rpc('anvil_setBalance', [SAFE, toHex(u('100'))]);
  await rpc('anvil_impersonateAccount', [SAFE]);

  console.log(`\nLocal chain ${RPC}: JobVault ${vault}, FloatPool ${pool}, USDT ${usdt}, registry ${registry}, Safe ${SAFE}\n`);

  const local = ['--chain-id', '31337', '--usdt', usdt, '--registry', registry];
  const ids = ['--safe', SAFE, '--vault', vault, '--pool', pool];
  const customers = [custA, custB].join(',');
  const check = (stage, extra = []) =>
    run('check-deployment.mjs', [...ids, ...local, '--customers', customers, '--seed', SEED, '--stage', stage, '--rpc-env', RPC_ENV, ...extra]);
  const batches = (extra) => run('safe-batches.mjs', [...local, '--rpc-env', RPC_ENV, ...extra]);
  const dir = join(tmp, 'batches');

  let r = check('deployed');
  expect(r.code === 0, 'check-deployment --stage deployed passes on the fresh deployment');
  r = check('wired');
  expect(r.code === 1 && failRow(r.out, 'JobVault.floatPool()'), 'check-deployment --stage wired fails before batch A');

  // ── What safe-batches must refuse ──
  // A string must appear in the output; a row name must be a FAIL row of the on-chain table.
  const refused = (what, extra, { text, row }) => {
    const neg = join(tmp, `refused-${total}`);
    const res = batches([...extra, '--out', neg]);
    expect(res.code === 1 && (text ? res.out.includes(text) : failRow(res.out, row)) && !existsSync(join(neg, 'batch-a.json')), `safe-batches refuses ${what}, and writes nothing`);
  };
  refused('a seed above the pool hard ceiling', [...ids, '--customers', customers, '--seed', '101'], { text: "above the pool's hard ceiling" });
  refused('a customer with no Agent ID', [...ids, '--customers', `${custA},${stranger}`, '--seed', SEED], { row: `${stranger} holds an Agent ID` });
  refused('a Safe that is not the admin', ['--safe', NOT_THE_SAFE, '--vault', vault, '--pool', pool, '--customers', customers, '--seed', SEED], { row: 'JobVault.admin()' });
  refused('a seed in wei instead of USDT', [...ids, '--customers', customers, '--seed', '6e19'], { text: 'plain USDT amount' });
  {
    const res = run('safe-batches.mjs', ['--usdt', usdt, ...ids, '--customers', customers, '--seed', SEED, '--out', join(tmp, 'refused-mainnet')]);
    expect(res.code === 1 && res.out.includes('cannot be changed on BSC'), 'safe-batches refuses another token for chain 56');
  }

  // ── Write the batches and check the files ──
  r = batches([...ids, '--customers', customers, '--seed', SEED, '--out', dir]);
  expect(r.code === 0, 'safe-batches writes both batches after the on-chain checks pass');
  const fileA = JSON.parse(readFileSync(join(dir, 'batch-a.json'), 'utf8'));
  const fileB = JSON.parse(readFileSync(join(dir, 'batch-b.json'), 'utf8'));
  for (const [name, file] of [['batch-a.json', fileA], ['batch-b.json', fileB]]) {
    const problems = formatProblems(file, 31337);
    expect(problems.length === 0, `${name} is in the Transaction Builder format, with a checksum the app accepts${problems.length ? `; ${problems.join(', ')}` : ''}`);
  }
  const ctx = { vault, pool, usdt };
  const callsA = fileA.transactions.map((tx) => decodeStep(tx, ctx));
  const callsB = fileB.transactions.map((tx) => decodeStep(tx, ctx));
  expect(
    callsA.map((s) => s?.functionName).join(',') === 'wireFloatPool,wireJobVault,setCaps,setMaxJobPayment,grantAdvanceEligibleCustomer,grantAdvanceEligibleCustomer',
    'batch A holds the runbook calls in order, one grant per customer',
  );
  expect(callsB.map((s) => s?.functionName).join(',') === 'setPaused,approve,deposit,setPaused', 'batch B holds the runbook calls in order');
  expect(callsB[1].args[0] === pool && callsB[1].args[1] === u(SEED), `batch B approves the pool for exactly ${SEED} USDT (${u(SEED)} units)`);

  r = batches([...ids, '--customers', customers, '--seed', SEED, '--out', dir, '--verify']);
  expect(r.code === 0, 'safe-batches --verify accepts the files it wrote');
  for (const [what, amount, needle] of [
    ['an unlimited approve', maxUint256, 'unlimited'],
    ['an approve one unit above the seed', u(SEED) + 1n, 'not exactly the seed'],
  ]) {
    const bad = join(tmp, `tampered-${total}`);
    mkdirSync(bad);
    writeFileSync(join(bad, 'batch-a.json'), JSON.stringify(fileA));
    const tampered = structuredClone(fileB);
    tampered.transactions[1].data = encodeFunctionData({ abi: USDT_SETUP_ABI, functionName: 'approve', args: [pool, amount] });
    tampered.meta.checksum = txBuilderChecksum(tampered); // so the approve is the only thing wrong
    writeFileSync(join(bad, 'batch-b.json'), JSON.stringify(tampered));
    r = batches([...ids, '--customers', customers, '--seed', SEED, '--out', bad, '--verify']);
    expect(r.code === 1 && r.out.includes(needle), `safe-batches --verify refuses a file with ${what}`);
  }

  // ── Run batch A as the Safe ──
  console.log('');
  let sent = true;
  for (const tx of fileA.transactions) sent = (await sendAsSafe(tx)) && sent;
  expect(sent, `the Safe sends all ${fileA.transactions.length} batch A transactions from the file`);
  r = check('wired');
  expect(r.code === 0, 'check-deployment --stage wired passes after batch A');

  // ── Run batch B as the Safe, stopping before its last call to see the seeded stage ──
  sent = true;
  for (const tx of fileB.transactions.slice(0, 3)) sent = (await sendAsSafe(tx)) && sent;
  expect(sent, 'the Safe sends batch B up to the deposit');
  r = check('seeded');
  expect(r.code === 0, 'check-deployment --stage seeded passes: pool open and seeded, vault paused');
  r = check('live');
  expect(r.code === 1 && failRow(r.out, 'JobVault.paused()'), 'check-deployment --stage live fails while the vault is still paused');
  expect(await sendAsSafe(fileB.transactions[3]), 'the Safe sends the last batch B transaction');
  r = check('live');
  expect(r.code === 0, 'check-deployment --stage live passes after batch B');

  // ── A wrong cap, on purpose ──
  const setCaps = (exposure, advance) => ({ to: pool, value: '0', data: encodeFunctionData({ abi: POOL_SETUP_ABI, functionName: 'setCaps', args: [exposure, advance] }) });
  expect(await sendAsSafe(setCaps(MAX_TOTAL_EXPOSURE, u('1'))), 'the Safe lowers maxAdvance to 1 USDT (applies at once)');
  r = check('live');
  expect(r.code === 1 && failRow(r.out, 'FloatPool.maxAdvance()'), 'check-deployment fails on the wrong maxAdvance');
  expect(await sendAsSafe(setCaps(MAX_TOTAL_EXPOSURE, MAX_ADVANCE)), 'the Safe sets it back to 2 USDT (a raise, so it queues for 2 days)');
  r = check('live');
  expect(r.code === 1 && failRow(r.out, 'FloatPool queued cap raise') && failRow(r.out, 'FloatPool.maxAdvance()'), 'check-deployment fails on the queued raise and the cap still at 1 USDT');
  r = check('live', ['--expect-cap-raise']);
  expect(r.code === 1 && !failRow(r.out, 'FloatPool queued cap raise'), 'with --expect-cap-raise the queued raise passes, the cap still fails');
  await rpc('evm_increaseTime', [2 * 86400 + 1]);
  await rpc('evm_mine');
  const execute = encodeFunctionData({ abi: parseAbi(['function executeCapsRaise()']), functionName: 'executeCapsRaise' });
  expect(await sendAsSafe({ to: pool, value: '0', data: execute }), 'the Safe executes the raise after the delay');
  r = check('live');
  expect(r.code === 0, 'check-deployment --stage live passes again');

  console.log(`\n${total - failures} of ${total} expectations met.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err.shortMessage ?? err.stack ?? err);
  process.exit(1);
});
