// The launch page: deploy Floatline on BSC mainnet from a browser wallet, one step at a time.
//
//   npm run launch                 # then open http://127.0.0.1:8790 in the browser with the wallet
//
// A local page for the team, served on 127.0.0.1 only. It holds no key and signs nothing: this
// server prepares each transaction, the page shows it, and the connected wallet sends it after its
// owner confirms it there. The server then reads the result back from the chain and runs the same
// checks as the command-line runbook (docs/MAINNET.md) before the next step opens.
//
// Steps, in order:
//   1. Connect a wallet on BSC. It pays the gas of every step.
//   2. The Safe that becomes JobVault's admin: a new Safe (the official Safe 1.4.1 contracts, with
//      the connected wallet as its one owner), or an official Safe that already exists.
//   3. Deploy JobVault, paused, with the Safe as admin. Once only: the page never prepares a deploy
//      once one is recorded here, in config.json or in deployments/ (stop rule 1), and never a
//      second one while an earlier one may still be on its way.
//   4. Record the deployment: apply-deployment.mjs --tx writes skills/floatline/config.json and
//      deployments/bsc-mainnet.json.
//   5. Safe transaction 1: setMaxJobPayment(5 USDT). Then check:deployment --stage capped.
//   6. Safe transaction 2: setPaused(false). Then check:deployment --stage live. The launch is
//      then complete, and the page prepares no further Safe transaction.
//   7. The source on BscScan: the verification file, or a verification run when
//      ETHERSCAN_API_KEY is set.
//
// Steps 5 and 6 go straight from the wallet when the connected wallet is the Safe's one and only
// owner (the Safe accepts its owner's own call as its signature). Any other Safe gets the
// Transaction Builder file to sign in the Safe app, as in the runbook, and the page reads the
// chain to see when it has executed.
//
// Options:
//   --port <n>                 default 8790
//   --rpc <url>                a local node only (an anvil fork, for the rehearsal)
//   --state-dir <dir>          where progress is kept; default backend/.launch (gitignored)
//   --config <file>            passed to apply-deployment: a rehearsal's scratch config.json
//   --out <file>               passed to apply-deployment: a rehearsal's scratch manifest
//   --website <url>            default https://floatline-sooty.vercel.app
//   --no-build                 skip forge build; the artifact in contracts/out must be current
//
// Environment:
//   BSC_RPC_URL                RPC for reads. Optional: without it the public nodes in
//                              config.json are used. It is never sent to the page or printed.
//   ETHERSCAN_API_KEY          optional; lets step 7 verify the source directly

import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  createPublicClient,
  http as httpTransport,
  parseAbi,
  encodeFunctionData,
  encodeAbiParameters,
  getAddress,
  isAddress,
  keccak256,
  concat,
  pad,
  toHex,
  getContractAddress,
  formatEther,
} from 'viem';
import { BSC_CHAIN_ID, BSC_USDT, AGENT_ID_REGISTRY, ZERO, MAX_JOB_PAYMENT, VAULT_READ_ABI, setupSteps, batchFile } from './setup-plan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(here, '..');
const REPO = resolve(BACKEND, '..');
const CONTRACTS = resolve(REPO, 'contracts');
const PAGE_DIR = resolve(BACKEND, 'launch');
const ARTIFACT = resolve(CONTRACTS, 'out', 'JobVault.sol', 'JobVault.json');
// Everything that decides the deployed bytecode (the same list as apply-deployment.mjs).
const CONTRACT_PATHS = ['contracts/src', 'contracts/script', 'contracts/foundry.toml', 'contracts/lib'];

// The official Safe contracts on BSC, from github.com/safe-global/safe-deployments (network 56),
// with the hash of their runtime code there. The server compares each hash with the chain before
// it prepares a Safe or accepts an existing one.
const SAFE_FACTORY = getAddress('0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67');
const SAFE_L2 = getAddress('0x29fcB43b46531BcA003ddC8FCB67FFE91900C762');
const SAFE_FALLBACK = getAddress('0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99');
const SAFE_CODE_HASHES = {
  [SAFE_FACTORY]: '0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317',
  [SAFE_L2]: '0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff',
  [SAFE_FALLBACK]: '0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9',
};
// The Safe singletons an existing Safe may point at: version, and the runtime code hash.
const SAFE_SINGLETONS = {
  [getAddress('0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552')]: ['1.3.0', '0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e'],
  [getAddress('0x69f4D1788e39c87893C980c06EdF4b7f686e2938')]: ['1.3.0', '0xbba688fbdb21ad2bb58bc320638b43d94e7d100f6f3ebaab0a4e4de6304b1c2e'],
  [getAddress('0x3E5c63644E683549055b9Be8653de26E0B4CD36E')]: ['1.3.0', '0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f'],
  [getAddress('0xfb1bffC9d739B8D520DaF37dF666da4C687191EA')]: ['1.3.0', '0x21842597390c4c6e3c1239e434a682b054bd9548eee5e9b1d6a4482731023c0f'],
  [getAddress('0x41675C099F32341bf84BFc5382aF534df5C7461a')]: ['1.4.1', '0x1fe2df852ba3299d6534ef416eefa406e56ced995bca886ab7a553e6d0c5e1c4'],
  [SAFE_L2]: ['1.4.1', '0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff'],
  [getAddress('0xFf51A5898e281Db6DfC7855790607438dF2ca44b')]: ['1.5.0', '0xdda019cbd7c867a533a2a86e5c53434fdc50b13122b5a5ddb4a8df61b31c20f2'],
  [getAddress('0xEdd160fEBBD92E350D4D398fb636302fccd67C7e')]: ['1.5.0', '0x180193227186ccb85316c94db1f0d156ed932b14712cfaac78901899178572dc'],
};
// Every Safe proxy answers masterCopy() (selector a619486e) itself, in a few hundred bytes of code.
const PROXY_MASTER_COPY = 'a619486e';
const FACTORY_ABI = parseAbi([
  'function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)',
  'function proxyCreationCode() pure returns (bytes)',
]);
const SAFE_ABI = parseAbi([
  'function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)',
  'function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool success)',
  'function getOwners() view returns (address[])',
  'function getThreshold() view returns (uint256)',
  'function VERSION() view returns (string)',
]);
const USDT_ABI = parseAbi(['function allowance(address owner, address spender) view returns (uint256)']);

const STEPS = ['safe', 'deploy', 'cap', 'open'];
const CHECK_STAGE = { deploy: 'deployed', cap: 'capped', open: 'live' };

class Refusal extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();

// ── options ─────────────────────────────────────────────────────────────────

const { values: opts } = parseArgs({
  options: {
    port: { type: 'string', default: '8790' },
    rpc: { type: 'string' },
    'state-dir': { type: 'string' },
    config: { type: 'string' },
    out: { type: 'string' },
    website: { type: 'string', default: 'https://floatline-sooty.vercel.app' },
    'no-build': { type: 'boolean', default: false },
    help: { type: 'boolean', default: false },
  },
  strict: true,
});
if (opts.help) {
  const lines = readFileSync(fileURLToPath(import.meta.url), 'utf8').split(/\r?\n/);
  console.log(lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exit(0);
}
const PORT = Number(opts.port);
if (!Number.isInteger(PORT) || PORT <= 0 || PORT > 65535) fail(`--port ${opts.port} is not a port`);
if (opts.rpc) {
  let url;
  try {
    url = new URL(opts.rpc);
  } catch {
    fail(`--rpc ${opts.rpc} is not a URL`);
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) fail('--rpc takes a local node only. Put a remote RPC URL in BSC_RPC_URL instead.');
}
if (Boolean(opts.config) !== Boolean(opts.out)) fail('--config and --out go together (a rehearsal writes both to scratch copies).');
const STATE_DIR = resolve(opts['state-dir'] ?? resolve(BACKEND, '.launch'));
const STATE_FILE = join(STATE_DIR, `state-${BSC_CHAIN_ID}.json`);
const CONFIG_FILE = resolve(opts.config ?? resolve(REPO, 'skills', 'floatline', 'config.json'));
const MANIFEST_FILE = resolve(opts.out ?? resolve(REPO, 'deployments', 'bsc-mainnet.json'));

function fail(message) {
  console.error(`Refused: ${message}`);
  process.exit(1);
}

// ── secrets out of everything that leaves the process ───────────────────────

const secrets = [];
/// A keyed RPC URL carries its key in the host, the path or the query. None of them may reach the
/// page, the state file or the terminal, so every text that leaves goes through here.
function noteSecret(url) {
  try {
    const u = new URL(url);
    secrets.push(url, url.replace(/\/+$/, ''), u.host, u.hostname);
    if (u.pathname.length > 1) secrets.push(u.pathname, u.pathname.replace(/^\/+|\/+$/g, ''));
    if (u.search.length > 1) secrets.push(u.search.slice(1));
    if (u.username) secrets.push(u.username);
    if (u.password) secrets.push(u.password);
  } catch {
    secrets.push(url);
  }
  secrets.sort((a, b) => b.length - a.length);
}
function redact(text) {
  let out = String(text ?? '');
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('<BSC_RPC_URL>');
  return out;
}
const errorText = (err) => redact(String(err?.shortMessage ?? err?.message ?? err).split('\n')[0].slice(0, 200));

// ── chain ───────────────────────────────────────────────────────────────────

/// The first RPC that is BSC and answers a lookup of an unknown transaction with "none" rather
/// than an error (bsc-rpc.publicnode.com answers 403 to that, which would stall every receipt
/// wait below).
async function pickRpc() {
  const config = JSON.parse(readFileSync(resolve(REPO, 'skills', 'floatline', 'config.json'), 'utf8').replace(/^﻿/, ''));
  const fromEnv = process.env.BSC_RPC_URL?.trim();
  if (fromEnv && !opts.rpc) noteSecret(fromEnv);
  const candidates = opts.rpc
    ? [{ url: opts.rpc, label: opts.rpc, local: true }]
    : fromEnv
      ? [{ url: fromEnv, label: '$BSC_RPC_URL' }]
      : (config.rpcUrls ?? []).map((url) => ({ url, label: url }));
  const notes = [];
  for (const c of candidates) {
    const client = createPublicClient({ transport: httpTransport(c.url, { timeout: 20_000, retryCount: 1 }) });
    try {
      const chainId = await client.getChainId();
      if (chainId !== BSC_CHAIN_ID) {
        notes.push(`${c.label} is chain ${chainId}`);
        continue;
      }
      await client.request({ method: 'eth_getTransactionReceipt', params: [keccak256(toHex(`floatline-probe-${Date.now()}`))] });
      return { ...c, client };
    } catch (err) {
      notes.push(`${c.label}: ${errorText(err)}`);
    }
  }
  fail(`no usable BSC RPC (${notes.join('; ') || 'none configured'}). Set BSC_RPC_URL to a keyed BSC endpoint.`);
}

// ── build ───────────────────────────────────────────────────────────────────

function tool(name) {
  const env = process.env[name.toUpperCase()];
  if (env) return env;
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  return existsSync(local) ? local : name;
}

function run(command, args, { cwd = BACKEND, env = {}, timeout = 600_000 } = {}) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const add = (chunk) => {
      output += chunk;
      if (output.length > 200_000) output = output.slice(-200_000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => child.kill(), timeout);
    child.on('error', (err) => {
      clearTimeout(timer);
      done({ code: -1, output: redact(`${output}\n${err.message}`) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, output: redact(output) });
    });
  });
}

const git = (...args) => execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

/// What the deploy step sends: the creation code built from this commit's contracts/.
async function prepareBuild() {
  const build = { commit: null, contractsClean: false, creationCode: null, error: null };
  try {
    build.commit = git('rev-parse', 'HEAD');
    build.contractsClean = git('status', '--porcelain', '--', ...CONTRACT_PATHS) === '';
  } catch {
    build.error = 'git is not available, so the deployed code cannot be tied to a commit.';
    return build;
  }
  if (!build.contractsClean) {
    build.error = 'contracts/ has uncommitted changes. Deploy from a committed tree: commit or discard them, then restart the page.';
    return build;
  }
  if (!opts['no-build']) {
    console.log('  forge build --skip test ...');
    const r = await run(tool('forge'), ['build', '--skip', 'test'], { cwd: CONTRACTS });
    if (r.code !== 0) {
      build.error = `forge build failed (exit ${r.code}). Install Foundry or set FORGE, then restart the page.`;
      return build;
    }
  }
  if (!existsSync(ARTIFACT)) {
    build.error = `No build at ${ARTIFACT}. Run forge build in contracts/.`;
    return build;
  }
  const artifact = JSON.parse(readFileSync(ARTIFACT, 'utf8'));
  const code = String(artifact.bytecode?.object ?? '');
  if (!/^0x[0-9a-fA-F]+$/.test(code) || code.length < 1000) {
    build.error = 'The JobVault artifact has no creation code.';
    return build;
  }
  build.creationCode = code;
  build.compiler = artifact.metadata?.compiler?.version ?? null;
  return build;
}

// ── state ───────────────────────────────────────────────────────────────────

// attempts[step]: the one transaction prepared for that step, bound to the wallet it was made for:
//   { wallet, to, data, nonce, handed, rev, at, ... }
// `handed` is set when the page passes it to the wallet, and cleared when the wallet refuses it.
// An attempt is dropped only when its transaction confirms as expected, or, for the deploy, when
// the chain shows it cannot still arrive.
function loadState() {
  const empty = { chainId: BSC_CHAIN_ID, wallet: null, safe: null, vault: null, attempts: {}, pending: null, results: {}, notes: {}, launched: false, rev: 0 };
  if (!existsSync(STATE_FILE)) return empty;
  const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  if (s.chainId !== BSC_CHAIN_ID) fail(`${STATE_FILE} is for chain ${s.chainId}`);
  return { ...empty, ...s };
}

function saveState() {
  mkdirSync(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, STATE_FILE);
}

// Every request runs alone, in arrival order: no poll can overwrite what another request just
// changed, and checks never run twice at once.
let queue = Promise.resolve();
function locked(fn) {
  const result = queue.then(fn);
  queue = result.catch(() => {});
  return result;
}

// ── reads ───────────────────────────────────────────────────────────────────

/// An official Safe: a Safe proxy whose singleton is one of the published Safe singletons, with
/// its published code, a matching VERSION(), and a sane owner set and threshold.
async function readSafe(address) {
  const client = rpc.client;
  const code = await client.getCode({ address });
  if (!code || code === '0x') return { address, ok: false, reason: 'no code at this address on BSC' };
  if (code.length > 2 + 2 * 400 || !code.toLowerCase().includes(PROXY_MASTER_COPY)) return { address, ok: false, reason: 'not a Safe proxy' };
  const singleton = getAddress(`0x${(await client.getStorageAt({ address, slot: '0x0' })).slice(-40)}`);
  const known = SAFE_SINGLETONS[singleton];
  if (!known) return { address, ok: false, reason: `its singleton ${singleton} is not one of the official Safe singletons on BSC` };
  const singletonCode = await client.getCode({ address: singleton });
  if (!singletonCode || keccak256(singletonCode) !== known[1]) return { address, ok: false, reason: `the singleton ${singleton} does not have the official Safe ${known[0]} code` };
  let owners, threshold, version;
  try {
    [owners, threshold, version] = await Promise.all([
      client.readContract({ address, abi: SAFE_ABI, functionName: 'getOwners' }),
      client.readContract({ address, abi: SAFE_ABI, functionName: 'getThreshold' }),
      client.readContract({ address, abi: SAFE_ABI, functionName: 'VERSION' }),
    ]);
  } catch (err) {
    return { address, ok: false, reason: `getOwners(), getThreshold() or VERSION() failed (${errorText(err)})` };
  }
  const t = Number(threshold);
  if (version !== known[0]) return { address, ok: false, reason: `VERSION() is ${version}, but the singleton is Safe ${known[0]}` };
  if (!owners.length || t < 1 || t > owners.length) return { address, ok: false, reason: `${owners.length} owners with threshold ${t} is not a usable Safe` };
  const soleOwner = owners.length === 1 && t === 1 && same(owners[0], state.wallet);
  return {
    address,
    ok: true,
    owners: owners.map((o) => getAddress(o)),
    threshold: t,
    version,
    singleton,
    // The wallet sends the two setup calls itself only as the Safe's one and only owner; any other
    // Safe signs them in the Safe app.
    direct: soleOwner,
  };
}

async function readVault(address) {
  const v = (functionName, args = []) => rpc.client.readContract({ address, abi: VAULT_READ_ABI, functionName, args });
  const code = await rpc.client.getCode({ address });
  if (!code || code === '0x') return { address, ok: false, reason: 'no code' };
  const [admin, asset, registry, paused, maxJobPayment, pendingAdmin] = await Promise.all([v('admin'), v('asset'), v('registry'), v('paused'), v('maxJobPayment'), v('pendingAdmin')]);
  const allowance = await rpc.client.readContract({ address: BSC_USDT, abi: USDT_ABI, functionName: 'allowance', args: [admin, address] });
  return { address, ok: true, admin, asset, registry, paused, maxJobPayment: maxJobPayment.toString(), pendingAdmin, safeAllowance: allowance.toString() };
}

let safeInfra = null;
async function checkSafeInfra() {
  if (safeInfra?.ok) return safeInfra;
  const problems = [];
  for (const [address, want] of Object.entries(SAFE_CODE_HASHES)) {
    const code = await rpc.client.getCode({ address }).catch(() => '0x');
    if (!code || code === '0x') problems.push(`${address} has no code`);
    else if (keccak256(code) !== want) problems.push(`${address} has code ${keccak256(code)}, not the official ${want}`);
  }
  safeInfra = { ok: problems.length === 0, problems };
  return safeInfra;
}

/// A JobVault recorded anywhere this launch writes: the config and the manifest.
function recordedVault() {
  try {
    const cfg = JSON.parse(readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, ''));
    if (cfg.jobVault && !same(cfg.jobVault, ZERO)) return { where: CONFIG_FILE, address: cfg.jobVault };
  } catch {}
  try {
    const m = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'));
    if (m?.contracts?.JobVault?.address) return { where: MANIFEST_FILE, address: m.contracts.JobVault.address };
  } catch {}
  return null;
}

// ── preparing transactions ──────────────────────────────────────────────────

function needWallet() {
  if (!state.wallet) throw new Refusal('Connect a wallet first.');
}

function attempt(step, fields) {
  state.rev += 1;
  state.attempts[step] = { ...fields, wallet: state.wallet, handed: false, rev: state.rev, at: new Date().toISOString() };
  delete state.notes[step];
  saveState();
  return state.attempts[step];
}

const answer = (a, summary, extra = {}) => ({ step: a.step, rev: a.rev, wallet: a.wallet, tx: { to: a.to, data: a.data, value: '0x0' }, summary, ...extra });

async function prepare(step, { nothingPending = false } = {}) {
  if (state.pending) throw new Refusal(`A transaction for "${state.pending.step}" is waiting to confirm. Wait for it, or forget it if it was dropped.`);
  needWallet();
  if (step === 'safe') return prepareSafe();
  if (step === 'deploy') return prepareDeploy(nothingPending);
  if (step === 'cap' || step === 'open') return prepareSetup(step);
  throw new Refusal(`Unknown step ${step}`, 400);
}

const safeSummary = (a) => [
  ['Contract', `Safe proxy factory ${SAFE_FACTORY} (official Safe 1.4.1)`],
  ['Call', 'createProxyWithNonce: a new Safe, version 1.4.1 (L2)'],
  ['Owner', `${a.wallet} (this wallet), the only owner; 1 signature needed`],
  ['New Safe', a.predicted],
  ['Value', '0 BNB'],
];

async function prepareSafe() {
  if (state.vault) throw new Refusal('JobVault is already deployed with its Safe; the Safe cannot change here.');
  const infra = await checkSafeInfra();
  if (!infra.ok) throw new Refusal(`The official Safe contracts do not match on this chain: ${infra.problems.join('; ')}`);
  // The same attempt until it resolves: the same salt gives the same address, so the Safe can be
  // created once only, and a lost answer from the wallet is found again at that address.
  const prior = state.attempts.safe;
  if (prior && same(prior.wallet, state.wallet)) {
    if (await adoptSafe(prior)) return { adopted: true, safe: state.safe.address };
    return answer({ ...prior, step: 'safe' }, safeSummary(prior));
  }
  const initializer = encodeFunctionData({ abi: SAFE_ABI, functionName: 'setup', args: [[state.wallet], 1n, ZERO, '0x', SAFE_FALLBACK, ZERO, 0n, ZERO] });
  const saltNonce = BigInt(Date.now());
  const data = encodeFunctionData({ abi: FACTORY_ABI, functionName: 'createProxyWithNonce', args: [SAFE_L2, initializer, saltNonce] });
  // The factory's CREATE2: salt = keccak256(keccak256(initializer) ++ saltNonce), code = the
  // proxy's creation code ++ the singleton as a word.
  const proxyCode = await rpc.client.readContract({ address: SAFE_FACTORY, abi: FACTORY_ABI, functionName: 'proxyCreationCode' });
  const predicted = getContractAddress({
    opcode: 'CREATE2',
    from: SAFE_FACTORY,
    salt: keccak256(concat([keccak256(initializer), toHex(saltNonce, { size: 32 })])),
    bytecode: concat([proxyCode, pad(SAFE_L2)]),
  });
  const a = attempt('safe', { step: 'safe', to: SAFE_FACTORY, data, predicted });
  return answer(a, safeSummary(a));
}

/// The Safe an attempt was for, if it exists now with the expected owner: then it is this
/// launch's Safe, whichever transaction created it.
async function adoptSafe(a) {
  const code = await rpc.client.getCode({ address: a.predicted });
  if (!code || code === '0x') return false;
  const safe = await readSafe(a.predicted);
  if (!safe.ok || !same(safe.singleton, SAFE_L2) || safe.threshold !== 1 || safe.owners.length !== 1 || !same(safe.owners[0], a.wallet)) {
    throw new Refusal(`A contract exists at ${a.predicted}, but it does not read back as this wallet's one-owner Safe 1.4.1: ${safe.reason ?? 'wrong owners or threshold'}.`);
  }
  state.safe = { address: getAddress(a.predicted), mode: 'created', createTx: a.hash ?? null };
  delete state.attempts.safe;
  saveState();
  return true;
}

async function prepareDeploy(nothingPending) {
  if (state.vault) throw new Refusal(`JobVault is already deployed at ${state.vault.address}. The page never deploys a second one (stop rule 1 in docs/MAINNET.md).`);
  const recorded = recordedVault();
  if (recorded) {
    throw new Refusal(`${recorded.where} already records JobVault ${recorded.address}. Never deploy a second one (stop rule 1 in docs/MAINNET.md); finish that deployment instead.`);
  }
  if (!state.safe) throw new Refusal('Set up the Safe first.');
  if (build.error) throw new Refusal(build.error);
  const safe = await readSafe(state.safe.address);
  if (!safe.ok) throw new Refusal(`The Safe ${state.safe.address} is not usable: ${safe.reason}`);

  const prior = state.attempts.deploy;
  if (prior) await settlePriorDeploy(prior, nothingPending);

  const nonce = await rpc.client.getTransactionCount({ address: state.wallet, blockTag: 'latest' });
  const args = encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [BSC_USDT, AGENT_ID_REGISTRY, state.safe.address]);
  const a = attempt('deploy', { step: 'deploy', to: null, data: concat([build.creationCode, args]), nonce, safe: state.safe.address, commit: build.commit });
  return answer(a, [
    ['Contract', 'JobVault, a new contract (your wallet shows "Contract deployment")'],
    ['Source', `contracts/src/JobVault.sol at commit ${build.commit.slice(0, 7)}, solc ${build.compiler ?? '?'}`],
    ['Admin', `${state.safe.address} (the Safe)`],
    ['Token', `${BSC_USDT} (USDT)`],
    ['Registry', `${AGENT_ID_REGISTRY} (Agent ID)`],
    ['Starts', 'paused, with no job cap: nothing can be escrowed until the two Safe steps'],
    ['Gas', 'about 5.8 million gas; at 0.05 gwei that is about 0.0003 BNB'],
    ['Value', '0 BNB'],
  ]);
}

/// Before a new deploy is prepared, the previous attempt must be shown not to arrive. Every
/// contract its wallet created since that attempt was prepared is read: one with this Safe as
/// admin is that deploy, and an unreadable one stops here. A deploy the page handed to the wallet
/// may still be waiting there; only the owner can see that, so the page asks before preparing
/// another.
async function settlePriorDeploy(prior, nothingPending) {
  const latest = await rpc.client.getTransactionCount({ address: prior.wallet, blockTag: 'latest' });
  for (let n = prior.nonce; n < latest; n++) {
    const at = getContractAddress({ from: prior.wallet, nonce: BigInt(n) });
    let code;
    try {
      code = await rpc.client.getCode({ address: at });
    } catch (err) {
      throw new Refusal(`Could not check ${at} for an earlier deploy (${errorText(err)}). Try again in a moment.`);
    }
    if (!code || code === '0x') continue;
    let admin;
    try {
      admin = await rpc.client.readContract({ address: at, abi: VAULT_READ_ABI, functionName: 'admin' });
    } catch {
      continue; // a contract without admin() is not a JobVault
    }
    if (same(admin, prior.safe)) {
      throw new Refusal(
        `${prior.wallet} already deployed a JobVault at ${at} with this Safe as admin. Do not deploy again: paste that deploy's transaction hash under "I already sent it" (BscScan lists it on ${at}).`,
      );
    }
  }
  // A later nonce proves nothing: the wallet may have sent something else first and still hold the
  // deploy. So a handed deploy always needs the owner's word that the wallet shows nothing pending.
  if (prior.handed && !nothingPending) {
    throw Object.assign(
      new Refusal(
        'The last deploy was handed to your wallet and has not confirmed. If the wallet shows it pending, wait for it, or paste its hash under "I already sent it". Only if the wallet shows nothing pending, prepare it again.',
      ),
      { code: 'maybe-pending' },
    );
  }
}

async function prepareSetup(step) {
  if (!state.vault) throw new Refusal('Deploy JobVault first.');
  if (state.launched) throw new Refusal('The launch is complete. Pausing and the job cap are the Safe\'s from here, in the Safe app.');
  if (!state.results.record?.ok) throw new Refusal('Record the deployment first (step 4).');
  const vault = await readVault(state.vault.address);
  // The checks run again now, on the chain as it is, not as it was at the last step.
  if (step === 'cap') {
    if (vault.maxJobPayment === MAX_JOB_PAYMENT.toString()) throw new Refusal('The job cap is already 5 USDT.');
    await runChecks('deploy');
    if (!state.results.deployed.ok) throw new Refusal('check:deployment --stage deployed does not pass now; see step 3.');
  }
  if (step === 'open') {
    if (vault.maxJobPayment !== MAX_JOB_PAYMENT.toString()) throw new Refusal('Set the job cap first: the contract refuses setPaused(false) while it is 0.');
    if (!vault.paused) throw new Refusal('JobVault is already open.');
    await runChecks('cap');
    if (!state.results.capped.ok) throw new Refusal('check:deployment --stage capped does not pass now; see step 5.');
  }
  const [cap, open] = setupSteps({ vault: state.vault.address });
  const plan = step === 'cap' ? cap : open;
  const inner = plan.steps[0];
  const safe = await readSafe(state.safe.address);
  if (!safe.ok) throw new Refusal(`The Safe ${state.safe.address} is not usable: ${safe.reason}`);
  const what = step === 'cap' ? 'setMaxJobPayment(5000000000000000000), the 5 USDT job cap' : 'setPaused(false): JobVault takes jobs from here on';
  if (!safe.direct) {
    // A Safe with more owners, or not owned by this wallet alone: its owners sign in the Safe app.
    const file = batchFile({ chainId: BSC_CHAIN_ID, safe: state.safe.address, name: plan.name, description: plan.description, steps: plan.steps });
    return {
      step,
      safeApp: true,
      file,
      fileName: plan.file,
      appUrl: `https://app.safe.global/apps/open?safe=bnb:${state.safe.address}&appUrl=https%3A%2F%2Fapps-portal.safe.global%2Ftx-builder`,
      summary: [
        ['Call', `JobVault.${what}`],
        ['Signers', `${safe.threshold} of the Safe's ${safe.owners.length} owners, in the Safe app`],
      ],
    };
  }
  // The Safe's own signature check accepts its owner's call as the signature ("v = 1": the owner
  // is the sender), so the one owner sends the call itself. safeTxGas and gasPrice are 0, so a
  // failing inner call reverts the whole transaction (GS013) instead of being recorded.
  const signature = concat([pad(state.wallet), pad('0x00'), '0x01']);
  const data = encodeFunctionData({
    abi: SAFE_ABI,
    functionName: 'execTransaction',
    args: [state.vault.address, 0n, inner.data, 0, 0n, 0n, 0n, ZERO, ZERO, signature],
  });
  const a = attempt(step, { step, to: state.safe.address, data });
  return answer(a, [
    ['Contract', `${state.safe.address} (your Safe), which calls JobVault ${state.vault.address}`],
    ['Call', `execTransaction: JobVault.${what}`],
    ['Value', '0 BNB'],
  ]);
}

// ── handing over and confirming ─────────────────────────────────────────────

function liveAttempt(step, rev) {
  const a = state.attempts[step];
  if (!a) throw new Refusal(`Nothing is prepared for "${step}". Prepare it again.`);
  if (rev !== undefined && a.rev !== rev) throw new Refusal('This preparation was replaced. Prepare it again.');
  if (!same(a.wallet, state.wallet)) throw new Refusal(`This was prepared for ${a.wallet}, but the page now uses ${state.wallet}. Prepare it again.`);
  return a;
}

/// The page calls this just before it opens the wallet, and the wallet's account must still be the
/// one the transaction was prepared for.
function handing(step, rev, account) {
  const a = liveAttempt(step, rev);
  if (!same(account, a.wallet)) throw new Refusal(`The wallet is on ${account}, but this was prepared for ${a.wallet}. Switch back, or prepare it again.`);
  if (state.pending) throw new Refusal(`A transaction for "${state.pending.step}" is still waiting.`);
  a.handed = true;
  saveState();
}

function rejected(step, rev) {
  const a = state.attempts[step];
  if (a && a.rev === rev) {
    a.handed = false;
    saveState();
  }
}

function sent(step, hash) {
  if (!STEPS.includes(step)) throw new Refusal(`Unknown step ${step}`, 400);
  if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Refusal('That is not a transaction hash.', 400);
  if (state.pending) throw new Refusal(`A transaction for "${state.pending.step}" is still waiting.`);
  const a = state.attempts[step];
  if (!a) throw new Refusal(`Nothing was prepared for "${step}" here.`);
  a.hash = hash;
  state.pending = { step, hash, rev: a.rev, at: new Date().toISOString() };
  saveState();
}

/// Reads the pending transaction's receipt once, and counts it only if it is exactly the
/// transaction prepared for that step: same sender, target, data and value, and for the deploy a
/// nonce at or after the one the wallet had when it was prepared.
async function finishPending() {
  const p = state.pending;
  if (!p) return;
  let receipt;
  try {
    receipt = await rpc.client.getTransactionReceipt({ hash: p.hash });
  } catch (err) {
    if (err?.name !== 'TransactionReceiptNotFoundError') state.notes.pending = `Could not read the receipt yet: ${errorText(err)}`;
    return;
  }
  let tx;
  try {
    tx = await rpc.client.getTransaction({ hash: p.hash });
  } catch (err) {
    state.notes.pending = `Could not read the transaction yet: ${errorText(err)}`;
    return;
  }
  const a = state.attempts[p.step];
  const close = (note) => {
    state.pending = null;
    if (note) state.notes[p.step] = note;
    else delete state.notes[p.step];
    delete state.notes.pending;
    saveState();
  };
  if (!a || a.rev !== p.rev) return close('The preparation this hash was for has been replaced. Prepare the step again.');
  const matches =
    same(tx.from, a.wallet) &&
    same(tx.input, a.data) &&
    (a.to ? same(tx.to, a.to) : !tx.to) &&
    tx.value === 0n &&
    (p.step !== 'deploy' || tx.nonce >= a.nonce);
  // A replacement the wallet made (speed up) carries the same sender, data and value and counts.
  if (!matches) return close(`Transaction ${p.hash} is not the one prepared for this step (sender, target, data or value differ), so it was not counted.`);
  if (receipt.status !== 'success') {
    a.handed = false;
    return close(`Transaction ${p.hash} reverted. Nothing changed; prepare it again.`);
  }

  if (p.step === 'safe') {
    // On a read error the attempt and the pending hash stay, and the next poll tries again.
    try {
      if (!(await adoptSafe(a))) return close(`Transaction ${p.hash} confirmed, but there is no Safe at ${a.predicted}.`);
    } catch (err) {
      if (err instanceof Refusal) return close(err.message);
      state.notes.pending = `Could not read the new Safe yet: ${errorText(err)}`;
      return;
    }
    state.safe.createTx = p.hash;
    return close();
  }
  if (p.step === 'deploy') {
    if (!receipt.contractAddress || !same(receipt.contractAddress, getContractAddress({ from: a.wallet, nonce: BigInt(tx.nonce) }))) {
      return close('The deploy transaction created no contract at the expected address.');
    }
    state.vault = { address: getAddress(receipt.contractAddress), deployTx: p.hash, block: Number(receipt.blockNumber), blockHash: receipt.blockHash, commit: a.commit };
    delete state.attempts.deploy;
    close();
    await runChecks('deploy');
    return;
  }
  delete state.attempts[p.step];
  close();
  await runChecks(p.step);
}

/// check:deployment at the stage that follows this step: the same PASS / FAIL table as the runbook.
async function runChecks(step) {
  const stage = CHECK_STAGE[step];
  const r = await run(process.execPath, ['scripts/check-deployment.mjs', '--vault', state.vault.address, '--safe', state.safe.address, '--stage', stage, '--rpc-env', 'FLOATLINE_LAUNCH_RPC'], {
    env: { FLOATLINE_LAUNCH_RPC: rpc.url },
    timeout: 120_000,
  });
  state.results[stage] = { ok: r.code === 0, output: r.output.trim(), at: new Date().toISOString() };
  if (stage === 'live' && r.code === 0) state.launched = true;
  saveState();
}

// ── record and verify ───────────────────────────────────────────────────────

async function record(merchant) {
  if (!state.vault) throw new Refusal('Deploy JobVault first.');
  if (!state.results.deployed?.ok) throw new Refusal('The checks after the deploy have not passed.');
  const args = ['scripts/apply-deployment.mjs', '--tx', state.vault.deployTx, '--website', opts.website];
  if (state.vault.commit) args.push('--deploy-commit', state.vault.commit);
  if (merchant) {
    if (!isAddress(merchant) || same(merchant, ZERO)) throw new Refusal('The merchant wallet is not an address (a mixed-case address must have the right checksum).', 400);
    args.push('--merchant', getAddress(merchant));
  }
  if (opts.config) args.push('--config', CONFIG_FILE, '--out', MANIFEST_FILE);
  // Running it again for the same deployment (to add the merchant, say) changes nothing else.
  const r = await run(process.execPath, args, { env: { BSC_RPC_URL: rpc.url }, timeout: 120_000 });
  state.results.record = { ok: r.code === 0, output: r.output.trim(), merchant: merchant || null, at: new Date().toISOString() };
  saveState();
}

async function verify(submit) {
  if (!state.vault) throw new Refusal('Deploy JobVault first.');
  const ctorArgs = encodeAbiParameters([{ type: 'address' }, { type: 'address' }, { type: 'address' }], [BSC_USDT, AGENT_ID_REGISTRY, state.safe.address]);
  const key = process.env.ETHERSCAN_API_KEY?.trim();
  if (submit) {
    if (!key) throw new Refusal('ETHERSCAN_API_KEY is not set where the page runs. Use the file instead.');
    const r = await run(
      tool('forge'),
      ['verify-contract', state.vault.address, 'src/JobVault.sol:JobVault', '--chain', '56', '--watch', '--constructor-args', ctorArgs, '--compiler-version', '0.8.26', '--num-of-optimizations', '200'],
      { cwd: CONTRACTS, timeout: 300_000 },
    );
    const ok = r.code === 0 && /successfully verified|already verified/i.test(r.output);
    state.results.verify = { ok, submitted: true, output: r.output.trim().split(/\r?\n/).slice(-15).join('\n'), at: new Date().toISOString() };
  } else {
    const r = await run(tool('forge'), ['verify-contract', state.vault.address, 'src/JobVault.sol:JobVault', '--chain', '56', '--show-standard-json-input'], {
      cwd: CONTRACTS,
      env: { ETHERSCAN_API_KEY: key || 'unused' },
      timeout: 300_000,
    });
    const start = r.output.indexOf('{');
    let json = null;
    try {
      json = JSON.parse(r.output.slice(start));
    } catch {}
    if (r.code !== 0 || !json) throw new Refusal(`forge could not write the verification file: ${r.output.trim().split(/\r?\n/).slice(-3).join(' ')}`, 500);
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(join(STATE_DIR, 'JobVault.standard-input.json'), JSON.stringify(json));
    state.results.verifyFile = { ok: true, constructorArgs: ctorArgs.slice(2), at: new Date().toISOString() };
  }
  saveState();
}

// ── status ──────────────────────────────────────────────────────────────────

async function status() {
  await finishPending();
  const [head, balance] = await Promise.all([rpc.client.getBlockNumber(), state.wallet ? rpc.client.getBalance({ address: state.wallet }) : null]);
  const safe = state.safe ? await readSafe(state.safe.address) : null;
  const vault = state.vault ? await readVault(state.vault.address).catch((err) => ({ address: state.vault.address, ok: false, reason: errorText(err) })) : null;
  const capped = vault?.ok && vault.maxJobPayment === MAX_JOB_PAYMENT.toString();
  const open = capped && vault.paused === false;
  // Catch up on checks that did not run: the server stopped between a deploy and its check, or a
  // Safe app signer sent a setup call without the page.
  if (vault?.ok && !state.pending) {
    if (!state.results.deployed) await runChecks('deploy');
    if (state.results.deployed?.ok) {
      if (open && !state.results.live) await runChecks('open');
      else if (capped && !open && !state.results.capped) await runChecks('cap');
    }
  }
  const liveOk = state.results.live?.ok === true;
  const cappedOk = state.results.capped?.ok === true || liveOk;
  const steps = {
    wallet: state.wallet ? 'done' : 'ready',
    safe: state.safe && safe?.ok ? 'done' : state.safe ? 'failed' : state.wallet ? 'ready' : 'locked',
    deploy: vault?.ok ? (state.results.deployed?.ok ? 'done' : 'failed') : state.safe && safe?.ok && !build.error ? 'ready' : 'locked',
    record: state.results.record?.ok ? 'done' : state.results.deployed?.ok ? 'ready' : 'locked',
    cap: capped ? (cappedOk ? 'done' : 'failed') : state.results.record?.ok && state.results.deployed?.ok && !state.launched ? 'ready' : 'locked',
    open: open ? (liveOk ? 'done' : 'failed') : capped && cappedOk && !state.launched ? 'ready' : 'locked',
    verify: state.results.verify?.ok ? 'done' : vault?.ok ? 'ready' : 'locked',
  };
  if (state.pending) steps[state.pending.step] = 'pending';
  return {
    network: { chainId: BSC_CHAIN_ID, rpc: rpc.label, head: head.toString(), local: Boolean(rpc.local) },
    build: { commit: build.commit, contractsClean: build.contractsClean, compiler: build.compiler ?? null, error: build.error },
    safeInfra,
    wallet: state.wallet ? { address: state.wallet, balance: balance === null ? null : formatEther(balance) } : null,
    safe: safe ? { ...safe, mode: state.safe.mode, createTx: state.safe.createTx ?? null } : null,
    vault: vault ? { ...vault, deployTx: state.vault.deployTx, block: state.vault.block } : null,
    recorded: state.vault ? null : recordedVault(),
    pending: state.pending,
    attempts: Object.fromEntries(Object.entries(state.attempts).map(([k, a]) => [k, { handed: a.handed, rev: a.rev, wallet: a.wallet, at: a.at }])),
    results: state.results,
    notes: state.notes,
    launched: state.launched,
    steps,
    etherscanKey: Boolean(process.env.ETHERSCAN_API_KEY?.trim()),
    website: opts.website,
  };
}

// ── HTTP ────────────────────────────────────────────────────────────────────

const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`]);
const ALLOWED_ORIGINS = new Set([...ALLOWED_HOSTS].map((h) => `http://${h}`));
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    ...extra,
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((done, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 10_000) reject(new Refusal('Body too large', 413));
    });
    req.on('end', () => {
      try {
        done(body ? JSON.parse(body) : {});
      } catch {
        reject(new Refusal('Body is not JSON', 400));
      }
    });
  });
}

const routes = {
  'GET /api/status': () => status(),
  'POST /api/wallet': async (body) => {
    if (!isAddress(body.address, { strict: false }) || same(body.address, ZERO)) throw new Refusal('Not an address', 400);
    const address = getAddress(body.address);
    if (state.wallet && !same(state.wallet, address) && state.pending) throw new Refusal('A transaction is still waiting; switch wallets after it confirms.');
    state.wallet = address;
    saveState();
    return status();
  },
  'POST /api/safe/use': async (body) => {
    needWallet();
    if (state.vault) throw new Refusal('JobVault is already deployed with its Safe; the Safe cannot change here.');
    if (state.pending) throw new Refusal('A transaction is still waiting.');
    if (!isAddress(body.address)) throw new Refusal('Not an address, or the checksum of a mixed-case address is wrong.', 400);
    const safe = await readSafe(getAddress(body.address));
    if (!safe.ok) throw new Refusal(`${body.address}: ${safe.reason}. JobVault's admin must be an official Safe, never a plain wallet.`, 400);
    state.safe = { address: safe.address, mode: 'existing' };
    // A deploy prepared for another Safe must not be sent now.
    delete state.attempts.deploy;
    saveState();
    return status();
  },
  'POST /api/prepare': async (body) => prepare(body.step, { nothingPending: body.nothingPending === true }),
  'POST /api/handing': async (body) => {
    handing(body.step, body.rev, body.account);
    return { ok: true };
  },
  'POST /api/rejected': async (body) => {
    rejected(body.step, body.rev);
    return { ok: true };
  },
  'POST /api/sent': async (body) => {
    sent(body.step, body.hash);
    return status();
  },
  'POST /api/recheck': async (body) => {
    if (!state.vault || !CHECK_STAGE[body.step]) throw new Refusal('Nothing to check yet.', 400);
    await runChecks(body.step);
    return status();
  },
  'POST /api/forget': async () => {
    if (state.pending) {
      const a = state.attempts[state.pending.step];
      if (a) delete a.hash;
    }
    state.pending = null;
    saveState();
    return status();
  },
  'POST /api/record': async (body) => {
    await record(body.merchant ? String(body.merchant).trim() : '');
    return status();
  },
  'POST /api/verify': async (body) => {
    await verify(Boolean(body.submit));
    return status();
  },
};

const server = http.createServer(async (req, res) => {
  // Only this machine, by name: a page on another site that resolves its own name to 127.0.0.1
  // (DNS rebinding) sends its own Host header and is refused here.
  if (!ALLOWED_HOSTS.has(req.headers.host ?? '')) return send(res, 403, { error: 'Wrong host' });
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (req.method === 'GET' && FILES[url.pathname]) {
    const [file, type] = FILES[url.pathname];
    return send(res, 200, readFileSync(join(PAGE_DIR, file)), type);
  }
  if (req.method === 'GET' && url.pathname === '/api/verify-file') {
    const path = join(STATE_DIR, 'JobVault.standard-input.json');
    if (!existsSync(path)) return send(res, 404, { error: 'Prepare the file first' });
    return send(res, 200, readFileSync(path), 'application/json', { 'content-disposition': 'attachment; filename="JobVault.standard-input.json"' });
  }
  const route = routes[`${req.method} ${url.pathname}`];
  if (!route) return send(res, 404, { error: 'Not found' });
  // Every API call carries this header, which a page on another site cannot send without a CORS
  // preflight this server never answers; a browser's Origin, when present, must be this page.
  if (req.headers['x-floatline-launch'] !== '1') return send(res, 403, { error: 'Missing x-floatline-launch header' });
  if (req.headers.origin && !ALLOWED_ORIGINS.has(req.headers.origin)) return send(res, 403, { error: 'Wrong origin' });
  try {
    const body = req.method === 'POST' ? await readBody(req) : {};
    send(res, 200, await locked(() => route(body)));
  } catch (err) {
    if (err instanceof Refusal) return send(res, err.status, { error: redact(err.message), code: err.code ?? null });
    console.error(`  error: ${errorText(err)}`);
    send(res, 500, { error: errorText(err) });
  }
});

// ── start ───────────────────────────────────────────────────────────────────

console.log('Floatline launch page');
if (process.env.ETHERSCAN_API_KEY?.trim()) secrets.push(process.env.ETHERSCAN_API_KEY.trim());
const rpc = await pickRpc();
console.log(`  BSC (chain 56) through ${rpc.label}${rpc.local ? ' (a local node: for the rehearsal only, never with a real wallet)' : ''}`);
const build = await prepareBuild();
if (build.error) console.log(`  deploy locked: ${build.error}`);
else console.log(`  JobVault built from commit ${build.commit.slice(0, 7)} (contracts/ clean)`);
const state = loadState();
if (state.prepared) {
  // A state file from the first version of this page: nothing was sent from it.
  delete state.prepared;
  saveState();
}
await checkSafeInfra().catch(() => null);
server.listen(PORT, '127.0.0.1', () => {
  console.log(`  open http://127.0.0.1:${PORT} in the browser that has your wallet`);
  console.log(`  progress is kept in ${STATE_FILE}. Ctrl+C stops the page; nothing is lost.`);
});
