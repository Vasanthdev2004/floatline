// Proves safe-batches.mjs and check-deployment.mjs on a local chain. It deploys JobVault with mock
// USDT and a mock Agent ID registry, gives a contract account the Safe's role, writes the two
// Safe transaction files, sends each transaction in them as that Safe, and runs check-deployment
// at each stage. It also feeds the file writer inputs it must refuse, tampers with written files,
// and breaks the deployment on purpose, and expects each of those to fail.
//
//   npm run check:batches        # needs `forge build --skip test` in ../contracts, and anvil
//
// Nothing here touches a real network. The chain runs on port 8575 (CHECK_ANVIL_PORT) and is
// stopped when the script exits, however it exits. The scripts under test never see the
// caller's BSC_RPC_URL.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, existsSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http, parseUnits, getAddress, toHex, toFunctionSelector, encodeFunctionData, parseAbi, maxUint256 } from 'viem';
import {
  VAULT_SETUP_ABI,
  VAULT_READ_ABI,
  USDT_READ_ABI,
  REGISTRY_ABI,
  MAX_JOB_PAYMENT,
  txBuilderChecksum,
  rawTxBuilderChecksum,
  decodeStep,
  planProblems,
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
const FILE_1 = '1-setMaxJobPayment.json';
const FILE_2 = '2-setPaused-false.json';
const u = (s) => parseUnits(s, 18);

// Calls the Safe must never be asked to sign, and the admin calls used to break things on purpose.
const ERC20_WRITE = parseAbi(['function approve(address spender, uint256 amount) returns (bool)']);
const VAULT_ADMIN = parseAbi(['function transferAdmin(address newAdmin)']);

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
  if (!existsSync(path)) throw new Error(`missing ${path}; run "forge build --skip test" in contracts/ first`);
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

/// Sends one transaction exactly as written, from the impersonated Safe.
async function sendAsSafe(tx) {
  try {
    const hash = await rpc('eth_sendTransaction', [{ from: SAFE, to: tx.to, data: tx.data, value: toHex(BigInt(tx.value ?? '0')) }]);
    return (await pub.waitForTransactionReceipt({ hash })).status === 'success';
  } catch (err) {
    console.log(`    | reverted: ${err.shortMessage ?? err.message}`);
    return false;
  }
}
const safeCall = (to, abi, functionName, args) => sendAsSafe({ to, value: '0', data: encodeFunctionData({ abi, functionName, args }) });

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
    ['MockUSDT', USDT_READ_ABI],
    ['MockRegistry', REGISTRY_ABI],
  ]) {
    const ids = new Set(Object.values(artifact(name).methodIdentifiers));
    for (const fn of abi.filter((x) => x.type === 'function')) if (!ids.has(toFunctionSelector(fn).slice(2))) missing.push(`${name}.${fn.name}`);
  }
  expect(missing.length === 0, `every function the scripts encode or read is in the compiled contracts${missing.length ? `; missing: ${missing.join(', ')}` : ''}`);
  const fp = artifact('JobVault').methodIdentifiers;
  expect(
    !Object.keys(fp).some((sig) => /^(floatPool|wireFloatPool|setCaps|deposit|grantAdvanceEligibleCustomer)\(/.test(sig)),
    'the compiled JobVault has no wiring, cap, deposit or customer-list function to call',
  );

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
    else console.log(`\nSafe transaction files kept in ${tmp}`);
  });

  // ── A fresh deployment, the way Deploy.s.sol leaves it: paused, no job cap, the Safe as admin ──
  const [deployer, custA, custB, stranger] = (await wallet.getAddresses()).map((a) => getAddress(a));
  const usdt = await deploy('MockUSDT', [], deployer);
  const registry = await deploy('MockRegistry', [], deployer);
  const vault = await deploy('JobVault', [usdt, registry, SAFE], deployer);
  // A second vault to break on purpose, and a contract that is not a JobVault at all.
  const other = await deploy('JobVault', [usdt, registry, SAFE], deployer);
  const notVault = await deploy('MockUSDT', [], deployer);
  const write = async (address, abi, functionName, args, account = deployer) =>
    pub.waitForTransactionReceipt({ hash: await wallet.writeContract({ address, abi, functionName, args, account }) });
  const mocks = parseAbi(['function setHandle(address account, string handle)', 'function mint(address to, uint256 amount)']);
  await write(registry, mocks, 'setHandle', [custA, 'harborlane']);
  await write(registry, mocks, 'setHandle', [custB, 'maplequay']);
  // The Safe is a contract on mainnet; any code makes the "has code" checks see one here.
  await rpc('anvil_setCode', [SAFE, '0x00']);
  await rpc('anvil_setCode', [NOT_THE_SAFE, '0x00']);
  await rpc('anvil_setBalance', [SAFE, toHex(u('100'))]);
  await rpc('anvil_impersonateAccount', [SAFE]);

  console.log(`\nLocal chain ${RPC}: JobVault ${vault}, USDT ${usdt}, registry ${registry}, Safe ${SAFE}\n`);

  const local = ['--chain-id', '31337', '--usdt', usdt, '--registry', registry];
  const ids = ['--safe', SAFE, '--vault', vault];
  const check = (stage, { vault: v = vault } = {}) => run('check-deployment.mjs', ['--safe', SAFE, '--vault', v, ...local, '--stage', stage, '--rpc-env', RPC_ENV]);
  const batches = (extra) => run('safe-batches.mjs', [...local, '--rpc-env', RPC_ENV, ...extra]);
  const dir = join(tmp, 'safe-batches');

  let r = check('deployed');
  expect(r.code === 0, 'check-deployment --stage deployed passes on the fresh deployment');
  r = check('capped');
  expect(r.code === 1 && failRow(r.out, 'JobVault.maxJobPayment()'), 'check-deployment --stage capped fails before transaction 1');

  // ── What safe-batches must refuse ──
  // A string must appear in the output; a row name must be a FAIL row of the on-chain table.
  const refused = (what, args, { text, row }) => {
    const neg = join(tmp, `refused-${total}`);
    const res = run('safe-batches.mjs', [...args, '--out', neg]);
    expect(res.code === 1 && (text ? res.out.includes(text) : failRow(res.out, row)) && !existsSync(join(neg, FILE_1)), `safe-batches refuses ${what}, and writes nothing`);
  };
  const onLocal = (extra) => [...local, '--rpc-env', RPC_ENV, ...extra];
  refused('a Safe that is not the admin', onLocal(['--safe', NOT_THE_SAFE, '--vault', vault]), { row: 'JobVault.admin()' });
  refused('an address that is not a JobVault', onLocal(['--safe', SAFE, '--vault', notVault]), { row: 'JobVault.asset()' });
  refused('the old --pool flag of the two-contract setup', onLocal([...ids, '--pool', other]), { text: 'FloatPool is gone' });
  refused('the old --seed flag', onLocal([...ids, '--seed', '60']), { text: 'nothing is seeded' });
  refused('another token for chain 56', ['--usdt', usdt, ...ids], { text: 'cannot be changed on BSC' });
  refused('chain 56 with no RPC to check against', [...ids], { text: 'nothing could be checked on chain 56' });
  {
    const drafts = join(tmp, 'drafts');
    const res = run('safe-batches.mjs', [...ids, '--offline', '--out', drafts]);
    expect(res.code === 0 && res.out.includes('drafts') && existsSync(join(drafts, FILE_1)), 'with --offline it writes chain 56 drafts and says they are drafts');
  }
  // Break the second vault one way at a time: any preflight mismatch is a FAIL.
  expect(await safeCall(other, VAULT_SETUP_ABI, 'setMaxJobPayment', [u('7')]), 'the Safe sets a 7 USDT job cap on a second vault');
  refused('a vault whose job cap is already something other than 5 USDT', onLocal(['--safe', SAFE, '--vault', other]), { row: 'JobVault.maxJobPayment()' });
  expect(await safeCall(other, VAULT_SETUP_ABI, 'setMaxJobPayment', [MAX_JOB_PAYMENT]), 'and puts it back to 5 USDT');
  expect(await safeCall(other, VAULT_ADMIN, 'transferAdmin', [stranger]), 'the Safe starts an admin handoff on the second vault');
  refused('a vault with an admin handoff under way', onLocal(['--safe', SAFE, '--vault', other]), { row: 'JobVault.pendingAdmin()' });
  expect(await safeCall(usdt, ERC20_WRITE, 'approve', [vault, 1n]), 'the Safe approves the vault for 1 unit of USDT, by mistake');
  refused('a Safe with a stray allowance to the vault', onLocal(ids), { row: 'USDT.allowance(the Safe, JobVault)' });
  expect(await safeCall(usdt, ERC20_WRITE, 'approve', [vault, 0n]), 'and sets it back to 0');

  // ── Write the files and check them ──
  r = batches([...ids, '--out', dir]);
  expect(r.code === 0, 'safe-batches writes both files after the on-chain checks pass');
  const file1 = JSON.parse(readFileSync(join(dir, FILE_1), 'utf8'));
  const file2 = JSON.parse(readFileSync(join(dir, FILE_2), 'utf8'));
  for (const [name, file] of [[FILE_1, file1], [FILE_2, file2]]) {
    const problems = formatProblems(file, 31337);
    expect(problems.length === 0, `${name} is in the Transaction Builder format, with a checksum the app accepts${problems.length ? `; ${problems.join(', ')}` : ''}`);
  }
  const ctx = { vault };
  const calls1 = file1.transactions.map((tx) => decodeStep(tx, ctx));
  const calls2 = file2.transactions.map((tx) => decodeStep(tx, ctx));
  expect(calls1.length === 1 && calls1[0]?.functionName === 'setMaxJobPayment' && calls1[0].args[0] === MAX_JOB_PAYMENT, `${FILE_1} holds exactly JobVault.setMaxJobPayment(${MAX_JOB_PAYMENT})`);
  expect(calls2.length === 1 && calls2[0]?.functionName === 'setPaused' && calls2[0].args[0] === false, `${FILE_2} holds exactly JobVault.setPaused(false)`);
  expect(planProblems([...file1.transactions, ...file2.transactions], ctx).length === 0, 'neither file approves anything, calls anything but the vault, or sends value');

  r = batches([...ids, '--out', dir, '--verify']);
  expect(r.code === 0, 'safe-batches --verify accepts the files it wrote');
  const tamper = (what, needle, edit) => {
    const bad = join(tmp, `tampered-${total}`);
    mkdirSync(bad);
    const files = { [FILE_1]: structuredClone(file1), [FILE_2]: structuredClone(file2) };
    edit(files);
    for (const [name, f] of Object.entries(files)) writeFileSync(join(bad, name), JSON.stringify(f));
    const res = batches([...ids, '--out', bad, '--verify']);
    expect(res.code === 1 && res.out.includes(needle), `safe-batches --verify refuses ${what}`);
  };
  const withChecksum = (f) => ((f.meta.checksum = txBuilderChecksum(f)), f);
  tamper('a job cap of 20 USDT instead of 5', 'expected JobVault.setMaxJobPayment', (f) => {
    f[FILE_1].transactions[0].data = encodeFunctionData({ abi: VAULT_SETUP_ABI, functionName: 'setMaxJobPayment', args: [u('20')] });
    withChecksum(f[FILE_1]);
  });
  tamper('an unlimited USDT approve added to the file', 'unlimited approve', (f) => {
    f[FILE_2].transactions.push({ to: usdt, value: '0', data: encodeFunctionData({ abi: ERC20_WRITE, functionName: 'approve', args: [vault, maxUint256] }), contractMethod: null, contractInputsValues: null });
    withChecksum(f[FILE_2]);
  });
  tamper('the two transactions in the wrong order', 'expected JobVault.setMaxJobPayment', (f) => {
    [f[FILE_1].transactions, f[FILE_2].transactions] = [f[FILE_2].transactions, f[FILE_1].transactions];
    withChecksum(f[FILE_1]);
    withChecksum(f[FILE_2]);
  });
  tamper('setPaused(true) where the file should open the vault', 'expected JobVault.setPaused', (f) => {
    f[FILE_2].transactions[0].data = encodeFunctionData({ abi: VAULT_SETUP_ABI, functionName: 'setPaused', args: [true] });
    withChecksum(f[FILE_2]);
  });
  tamper('a file edited without its checksum', 'checksum does not match', (f) => {
    f[FILE_1].meta.description += ' (edited)';
  });

  // ── Send the transactions as the Safe ──
  console.log('');
  expect(!(await sendAsSafe(file2.transactions[0])), 'the vault refuses to open before the job cap is set (transaction 2 sent first reverts)');
  expect(await sendAsSafe(file1.transactions[0]), `the Safe sends transaction 1 from ${FILE_1}`);
  r = check('capped');
  expect(r.code === 0, 'check-deployment --stage capped passes after transaction 1');
  r = check('live');
  expect(r.code === 1 && failRow(r.out, 'JobVault.paused()'), 'check-deployment --stage live fails while the vault is still paused');
  r = batches([...ids, '--out', join(tmp, 'again')]);
  expect(r.code === 0 && r.out.includes('transaction 1 has run'), 'safe-batches run again says transaction 1 has run');
  expect(await sendAsSafe(file2.transactions[0]), `the Safe sends transaction 2 from ${FILE_2}`);
  r = check('live');
  expect(r.code === 0, 'check-deployment --stage live passes after transaction 2');

  // ── With a job in escrow ──
  const price = u('3');
  await write(usdt, mocks, 'mint', [custA, price]);
  await write(usdt, ERC20_WRITE, 'approve', [vault, price], custA);
  const deadline = (await pub.getBlock()).timestamp + 86400n;
  const post = parseAbi(['function postJob(bytes32 jobSalt, uint256 customerPayment, uint256 maxOperatingBudget, bytes32 termsHash, uint64 deadline) returns (bytes32)']);
  const posted = await write(vault, post, 'postJob', [toHex(1n, { size: 32 }), price, price, toHex(2n, { size: 32 }), deadline], custA);
  expect(posted.status === 'success', 'a holder posts a 3 USDT job with an exact approval');
  r = check('live');
  expect(r.code === 0 && r.out.includes('3 USDT held, 3 USDT escrowed'), 'check-deployment --stage live passes with the job in escrow');

  // ── Wrong on purpose ──
  expect(await safeCall(vault, VAULT_SETUP_ABI, 'setMaxJobPayment', [u('6')]), 'the Safe sets the job cap to 6 USDT');
  r = check('live');
  expect(r.code === 1 && failRow(r.out, 'JobVault.maxJobPayment()'), 'check-deployment fails on the wrong job cap');
  expect(await safeCall(vault, VAULT_SETUP_ABI, 'setMaxJobPayment', [MAX_JOB_PAYMENT]), 'the Safe sets it back to 5 USDT');
  expect(await safeCall(vault, VAULT_SETUP_ABI, 'setPaused', [true]), 'the Safe pauses the vault');
  r = check('live');
  expect(r.code === 1 && failRow(r.out, 'JobVault.paused()'), 'check-deployment --stage live fails while paused');
  expect(await safeCall(vault, VAULT_SETUP_ABI, 'setPaused', [false]), 'the Safe opens it again');
  r = check('live');
  expect(r.code === 0, 'check-deployment --stage live passes again');

  console.log(`\n${total - failures} of ${total} expectations met.`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err.shortMessage ?? err.stack ?? err);
  process.exit(1);
});
