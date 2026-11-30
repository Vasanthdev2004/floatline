// Launch day, rehearsed end to end on a BSC mainnet fork, as one re-runnable command.
//
//   npm run rehearse:fork        # needs Foundry (anvil and forge) and `npm install` here
//
// In order, the way the team will do it on mainnet:
//   1. anvil forks BSC a few blocks behind the head (chain id stays 56)
//   2. a stand-in Safe (an address given code and impersonated) and a funded deployer
//   3. the unmodified contracts/script/Deploy.s.sol, broadcast to the fork
//   4. 60 USDT for the Safe
//   5. two real Agent ID holders, one as the customer and one as the operator
//   6. `npm run safe:batches`, every transaction in batch A and B sent from the Safe as written,
//      and `npm run check:deployment` after each (stage wired, then live)
//   7. one posted job: exact approve, postJob, claimJob, requestAdvance, startWork,
//      submitDelivery, acceptDelivery, then the receipt, the credit and every allowance
//   8. the backend API (src/server.mjs) indexing the fork: the gate, the job and its receipt
//   9. a PASS / FAIL summary; exit 1 on any FAIL
//
// Environment:
//   BSC_RPC_URL           the node to fork. Default https://bsc-rpc.publicnode.com: the fork
//                         needs only recent state, which public nodes keep.
//   REHEARSE_ANVIL_PORT   the fork's port (default 8570)
//   REHEARSE_API_PORT     the backend's port (default 8571)
//   REHEARSE_OPERATOR, REHEARSE_CUSTOMER
//                         two Agent ID holders to use instead of the defaults (the two in
//                         contracts/test/BscFork.t.sol, or recent holders if those no longer hold)
//   REHEARSE_KEEP_TEMP=1  keep the temporary folder (batches, broadcast, config, index)
//
// It never writes to a real network and never uses a real key: BSC is only read, through a
// small relay in this process (see startRelay), and every transaction goes to the local fork,
// from accounts anvil impersonates. Forge's broadcast and cache files go to a temporary folder,
// so contracts/broadcast/Deploy.s.sol/56/, where the real deploy records its addresses, is never
// written; it is checked after forge runs and a change is reported as a FAIL, never repaired by
// deleting or copying files. Forge gets no ETH_* or FOUNDRY_* variable from the caller's shell,
// so no keystore, sender or profile set there can reach it. anvil and the
// API are stopped and the temporary folder removed when the script exits, however it exits.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPublicClient,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  keccak256,
  parseAbi,
  parseEventLogs,
  parseUnits,
  toBytes,
  toHex,
} from 'viem';
import {
  BSC_CHAIN_ID,
  BSC_USDT,
  AGENT_ID_REGISTRY,
  MAX_ADVANCE,
  USDT_READ_ABI,
  REGISTRY_ABI,
  decodeStep,
  approvalProblems,
  describeStep,
  usdt,
  same,
  errorText,
} from './setup-plan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(here, '..');
const ROOT = resolve(BACKEND, '..');
const CONTRACTS = join(ROOT, 'contracts');

const DEFAULT_RPC = 'https://bsc-rpc.publicnode.com';
const UPSTREAM = process.env.BSC_RPC_URL?.trim() || DEFAULT_RPC;
// A keyed URL is never printed: the output names the variable instead.
const UPSTREAM_LABEL = process.env.BSC_RPC_URL?.trim() ? '$BSC_RPC_URL' : DEFAULT_RPC;
const ANVIL_PORT = portFromEnv('REHEARSE_ANVIL_PORT', 8570);
const API_PORT = portFromEnv('REHEARSE_API_PORT', 8571);
const FORK = `http://127.0.0.1:${ANVIL_PORT}`;
const API = `http://127.0.0.1:${API_PORT}`;
// The batch script takes its RPC from a named variable; this one carries the fork's local URL.
const FORK_RPC_ENV = 'REHEARSE_FORK_RPC';
const KEEP_TEMP = process.env.REHEARSE_KEEP_TEMP === '1';

// A few blocks behind the head, so every node behind a load-balanced public URL has the block.
const FORK_DEPTH = 5n;
// anvil's first dev account: anvil holds its key, so forge can broadcast with --unlocked.
const DEPLOYER = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
// Unused on BSC (no code, no Agent ID); easy to spot in the output.
const SAFE = getAddress('0x5afe5afe5afe5afe5afe5afe5afe5afe5afe5afe');
const NON_HOLDER = getAddress('0x0000000000000000000000000000bad0bad0bad0');
// The two public holders contracts/test/BscFork.t.sol uses.
const DEFAULT_OPERATOR = getAddress('0x8e3E2602C762629C5cBFf43eE1F44f9Dca5bdB89');
const DEFAULT_CUSTOMER = getAddress('0xc4dAc9e9B2F0243C5314e6a9a5739EeDDB29Bac0');

const SEED = '60';
const PRICE = parseUnits('3', 18);
const BUDGET = PRICE;
const STATUS = ['Created', 'Funded', 'InProgress', 'Delivered', 'Accepted', 'Refunded', 'Cancelled', 'Posted'];

const ERC20 = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
]);
const REGISTRY_TRANSFER = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)']);

const fork = createPublicClient({ transport: http(FORK, { timeout: 180_000, retryCount: 1 }), pollingInterval: 100 });
const upstream = createPublicClient({ transport: http(UPSTREAM, { timeout: 30_000, retryCount: 3 }) });
const rpc = (method, params = []) => fork.request({ method, params });
const read = (address, abi, functionName, args = []) => fork.readContract({ address, abi, functionName, args });
const balanceOf = (a) => read(BSC_USDT, USDT_READ_ABI, 'balanceOf', [a]);
const allowance = (owner, spender) => read(BSC_USDT, USDT_READ_ABI, 'allowance', [owner, spender]);
const codeAt = async (address) => (await fork.getCode({ address })) ?? '0x';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── results ──

/// A failed `must` stops the run: everything after it depends on it.
class Abort extends Error {}

const results = [];
let stage = '';
function section(title) {
  stage = title;
  console.log(`\n== ${title} ==`);
}
function check(ok, what) {
  results.push({ stage, what, ok: Boolean(ok) });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}`);
  return Boolean(ok);
}
function must(ok, what) {
  if (!check(ok, what)) throw new Abort(what);
}

// ── processes and the temporary folder ──

const children = new Set();
let tmp = null;
let relay = null;

function cleanup() {
  relay?.close();
  relay = null;
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
  children.clear();
  if (tmp && !KEEP_TEMP) {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  }
}
process.on('exit', cleanup);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => {
    console.log(`\nStopped by ${sig}.`);
    process.exit(130);
  });
}

function stop(child) {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) return done();
    child.once('exit', () => done());
    child.kill();
    setTimeout(done, 5000);
  }).then(() => children.delete(child));
}

function tool(name) {
  const fromEnv = process.env[name.toUpperCase()];
  if (fromEnv) return fromEnv;
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  return existsSync(local) ? local : name;
}

function portFromEnv(name, fallback) {
  const p = Number(process.env[name] || fallback);
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`${name}=${process.env[name]} is not a port`);
  return p;
}

function portTaken(port) {
  return new Promise((done) => {
    const s = connect({ port, host: '127.0.0.1' });
    s.setTimeout(500);
    s.once('connect', () => {
      s.destroy();
      done(true);
    });
    s.once('timeout', () => {
      s.destroy();
      done(false);
    });
    s.once('error', () => done(false));
  });
}

/// The end of a long-running child's output, kept in memory and shown only if that child fails.
function tail(child, limit = 12_000) {
  const buf = { text: '' };
  const keep = (b) => (buf.text = (buf.text + b.toString()).slice(-limit));
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  return buf;
}
const redact = (text) => text.split(UPSTREAM).join('<BSC_RPC_URL>');
const indent = (text) => text.trimEnd().split(/\r?\n/).map((l) => `    | ${l}`).join('\n');

// ── chain helpers ──

let errorAbi = [];

/// The custom error inside a failed call, decoded against the compiled contracts.
function revertReason(err) {
  const withData = err?.walk?.((e) => typeof e?.data === 'string' && e.data.startsWith('0x') && e.data.length >= 10);
  if (withData) {
    try {
      const d = decodeErrorResult({ abi: errorAbi, data: withData.data });
      return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
    } catch {}
  }
  return errorText(err);
}

/// Sends one transaction from an impersonated account and waits for it. A revert stops the run.
async function send(from, to, data, label) {
  let hash;
  try {
    hash = await rpc('eth_sendTransaction', [{ from, to, data, value: '0x0' }]);
  } catch (err) {
    throw new Abort(`${label} was refused: ${revertReason(err)}`);
  }
  const receipt = await fork.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (receipt.status !== 'success') throw new Abort(`${label} reverted (tx ${hash})`);
  return receipt;
}
const call = (from, to, abi, functionName, args, label = functionName) => send(from, to, encodeFunctionData({ abi, functionName, args }), label);

/// What a call would revert with, read with eth_call, or null if it would succeed.
async function revertOf(from, address, abi, functionName, args) {
  try {
    await fork.simulateContract({ account: from, address, abi, functionName, args });
    return null;
  } catch (err) {
    const reverted = err?.walk?.((e) => e?.name === 'ContractFunctionRevertedError');
    if (reverted?.data) return { name: reverted.data.errorName, args: reverted.data.args ?? [] };
    return { name: `unknown: ${errorText(err)}`, args: [] };
  }
}

let usdtSlot = null;

/// Sets an account's USDT balance on the fork by writing the token's balance mapping. The slot is
/// found the way forge's `deal` finds it: write a probe value to each candidate slot and keep the
/// one balanceOf reads back.
async function setUsdt(account, amount) {
  const keyAt = (slot) => keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [account, slot]));
  const write = (key, value) => rpc('anvil_setStorageAt', [BSC_USDT, key, toHex(value, { size: 32 })]);
  if (usdtSlot === null) {
    const probe = 0x5afe5afe5afe5afe5afen;
    for (let slot = 0n; slot < 32n && usdtSlot === null; slot++) {
      const key = keyAt(slot);
      const before = BigInt(await rpc('eth_getStorageAt', [BSC_USDT, key, 'latest']));
      await write(key, probe);
      if ((await balanceOf(account)) === probe) usdtSlot = slot;
      await write(key, before);
    }
    if (usdtSlot === null) throw new Abort("could not find USDT's balance slot in the first 32 storage slots");
  }
  await write(keyAt(usdtSlot), amount);
  return usdtSlot;
}

async function holderAt(address) {
  const [balance, handle, code] = await Promise.all([
    read(AGENT_ID_REGISTRY, REGISTRY_ABI, 'balanceOf', [address]),
    read(AGENT_ID_REGISTRY, REGISTRY_ABI, 'handleOf', [address]),
    codeAt(address),
  ]);
  return { address, balance, handle, code };
}
// An EOA, or one with an EIP-7702 delegation: either can send its own transactions.
const usableHolder = (h) => h.balance > 0n && h.handle.length > 0 && (h.code === '0x' || h.code.startsWith('0xef0100'));

/// Recent Agent ID holders, from the registry's Transfer logs just before the fork block. Public
/// nodes keep only recent logs, which is all this needs.
async function recentHolders(need, forkBlock, taken) {
  const seen = new Set(taken.map((h) => h.address.toLowerCase()));
  const handles = new Set(taken.map((h) => h.handle));
  const found = [];
  for (let i = 0n; i < 20n && found.length < need; i++) {
    const toBlock = forkBlock - i * 1000n;
    const logs = await upstream.getLogs({ address: AGENT_ID_REGISTRY, event: REGISTRY_TRANSFER[0], fromBlock: toBlock - 999n, toBlock, strict: false });
    for (const l of logs.reverse()) {
      const to = l.args?.to;
      if (!to || seen.has(to.toLowerCase())) continue;
      seen.add(to.toLowerCase());
      const h = await holderAt(getAddress(to));
      if (usableHolder(h) && !handles.has(h.handle)) {
        found.push(h);
        handles.add(h.handle);
      }
      if (found.length >= need) break;
    }
  }
  return found;
}

/// The customer and the operator: from the environment, else the fork test's defaults, else
/// recent holders. Each must hold an Agent ID at the fork block, with different handles.
async function pickHolders(forkBlock) {
  const picked = {};
  const fallbacks = [];
  for (const [role, envName, fallback] of [
    ['customer', 'REHEARSE_CUSTOMER', DEFAULT_CUSTOMER],
    ['operator', 'REHEARSE_OPERATOR', DEFAULT_OPERATOR],
  ]) {
    const fromEnv = process.env[envName]?.trim();
    if (fromEnv && !isAddress(fromEnv)) throw new Abort(`${envName}=${fromEnv} is not an address`);
    const h = await holderAt(getAddress(fromEnv || fallback));
    if (usableHolder(h)) picked[role] = h;
    else if (fromEnv) throw new Abort(`${envName} ${h.address} holds no Agent ID at block ${forkBlock} (balance ${h.balance}, handle "${h.handle}")`);
    else {
      console.log(`  ${role} default ${h.address} no longer holds an Agent ID; looking for a recent holder`);
      fallbacks.push(role);
    }
  }
  if (picked.customer && picked.operator && picked.customer.handle === picked.operator.handle) throw new Abort('the customer and the operator hold the same Agent ID');
  if (fallbacks.length) {
    const taken = [{ address: SAFE, handle: '' }, { address: NON_HOLDER, handle: '' }, ...Object.values(picked)];
    const found = await recentHolders(fallbacks.length, forkBlock, taken);
    for (const role of fallbacks) picked[role] = found.shift();
    if (!picked.customer || !picked.operator) throw new Abort('could not find two Agent ID holders in the registry logs before the fork block');
  }
  return picked;
}

/// Lists a folder before forge runs, and says afterwards whether forge changed it. It only reports:
/// it never deletes, copies or restores anything, so a real deploy record next to it is never
/// touched by the rehearsal itself.
function guard(dir) {
  const list = (d) =>
    existsSync(d)
      ? readdirSync(d, { recursive: true })
          .map((f) => join(d, f))
          .filter((f) => statSync(f).isFile())
          .map((f) => `${relative(d, f)} ${statSync(f).size} ${statSync(f).mtimeMs}`)
          .sort()
          .join('\n')
      : null;
  const before = list(dir);
  return { dir, unchanged: () => list(dir) === before };
}

/// Runs a command to the end and collects its output. Never spawnSync: the relay that feeds the
/// fork lives in this process, and a blocked event loop would starve anvil while forge waits on it.
function run(command, args, { cwd, env, timeoutMs = 900_000 }) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (out += b));
    const timer = setTimeout(() => {
      out += `\n(stopped after ${timeoutMs / 1000} s)`;
      child.kill();
    }, timeoutMs);
    child.once('error', (err) => {
      clearTimeout(timer);
      children.delete(child);
      done({ code: null, out: `${out}\ncould not start ${command}: ${err.message}` });
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      children.delete(child);
      done({ code, out });
    });
  });
}

/// Runs one of the backend's npm scripts, through npm when this was started with `npm run`, and
/// otherwise with the exact command package.json gives it.
async function npmRun(script, args) {
  const npmCli = process.env.npm_execpath;
  const viaNpm = Boolean(npmCli && /npm-cli\.c?js$/.test(npmCli));
  const command = JSON.parse(readFileSync(join(BACKEND, 'package.json'), 'utf8')).scripts[script];
  const [bin, ...rest] = command.split(' ');
  if (bin !== 'node') throw new Abort(`package.json script ${script} is "${command}", expected a node command`);
  const argv = viaNpm ? [npmCli, 'run', script, '--', ...args] : [...rest, ...args];
  console.log(`  $ ${viaNpm ? `npm run ${script} --` : command} ${args.join(' ')}`);
  const r = await run(process.execPath, argv, { cwd: BACKEND, env: { ...process.env, [FORK_RPC_ENV]: FORK }, timeoutMs: 300_000 });
  if (r.out.trim()) console.log(indent(r.out));
  return r;
}

// Lookups of one transaction by its hash.
const HASH_LOOKUPS = new Set(['eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getRawTransactionByHash']);
// The relay only reads. Anything that would send or sign is refused before it reaches BSC.
const WRITES = /^(eth_send|eth_sign|personal_|wallet_|eth_submit)/;

/// The fork reads BSC through this relay. anvil asks the upstream node about any transaction it
/// does not have yet, including its own while that one is still being mined, and
/// bsc-rpc.publicnode.com answers a hash it does not know with HTTP 403 ("archive requests
/// require a personal token"), which fails forge's wait for its receipt. A fork only ever looks
/// up its own transactions, so the relay answers hash lookups with null (not found yet) and
/// passes everything else through unchanged. It also keeps the upstream URL, which may hold a
/// key, out of anvil's command line. It listens on a port the system picks.
async function startRelay() {
  const stats = { forwarded: 0, answered: 0, refused: 0 };
  const server = createServer(async (req, res) => {
    const reply = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
    };
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const batch = Array.isArray(msg) ? msg : [msg];
      const refused = batch.filter((m) => WRITES.test(String(m?.method ?? '')));
      if (refused.length) {
        stats.refused += refused.length;
        const no = (m) => ({ jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32601, message: `relay: ${m?.method} is refused; the rehearsal only reads BSC` } });
        return reply(200, Array.isArray(msg) ? batch.map(no) : no(msg));
      }
      const local = new Map(batch.filter((m) => HASH_LOOKUPS.has(m?.method)).map((m) => [m, { jsonrpc: '2.0', id: m.id, result: null }]));
      stats.answered += local.size;
      const rest = batch.filter((m) => !local.has(m));
      let upstreamAnswers = [];
      if (rest.length) {
        stats.forwarded += rest.length;
        const up = await fetch(UPSTREAM, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(Array.isArray(msg) ? rest : rest[0]),
          signal: AbortSignal.timeout(60_000),
        });
        const text = await up.text();
        // A lone call is passed back exactly as the node answered it, errors and status included.
        if (!Array.isArray(msg)) return reply(up.status, text);
        upstreamAnswers = JSON.parse(text);
      }
      if (!Array.isArray(msg)) return reply(200, local.get(msg));
      const byId = new Map(upstreamAnswers.map((a) => [a.id, a]));
      reply(200, batch.map((m) => local.get(m) ?? byId.get(m.id)));
    } catch (err) {
      reply(502, { jsonrpc: '2.0', id: null, error: { code: -32603, message: `relay: ${errorText(err)}` } });
    }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, stats, close: () => (server.closeAllConnections(), server.close()) };
}

async function ping() {
  try {
    const res = await fetch(FORK, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}',
      signal: AbortSignal.timeout(2000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function getJson(path) {
  const res = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(60_000) });
  return { status: res.status, body: await res.json() };
}

// ── the rehearsal ──

async function main() {
  console.log('Floatline launch rehearsal on a BSC mainnet fork');
  console.log(`  forks ${UPSTREAM_LABEL} (read only); anvil on ${FORK}, the API on ${API}`);

  // 1 ── the fork
  section('1. Fork BSC');
  for (const [name, port] of [['REHEARSE_ANVIL_PORT', ANVIL_PORT], ['REHEARSE_API_PORT', API_PORT]]) {
    if (await portTaken(port)) throw new Abort(`port ${port} is already in use; set ${name} to a free port`);
  }
  const upstreamChain = await upstream.getChainId();
  must(upstreamChain === BSC_CHAIN_ID, `${UPSTREAM_LABEL} is BSC mainnet (chain id ${upstreamChain})`);
  const head = await upstream.getBlockNumber();
  const forkBlock = head - FORK_DEPTH;
  tmp = mkdtempSync(join(tmpdir(), 'floatline-rehearse-'));

  relay = await startRelay();
  // Storage caching is off so a run leaves nothing behind in ~/.foundry/cache.
  const anvil = spawn(tool('anvil'), ['--fork-url', relay.url, '--fork-block-number', String(forkBlock), '--port', String(ANVIL_PORT), '--no-storage-caching'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(anvil);
  const anvilLog = tail(anvil);
  const spawnError = new Promise((_, fail) => anvil.once('error', (e) => fail(new Abort(`could not start anvil (${e.message}); install Foundry or set ANVIL`))));
  const ready = (async () => {
    for (const until = Date.now() + 120_000; Date.now() < until; await sleep(250)) {
      if (anvil.exitCode !== null) throw new Abort(`anvil exited with code ${anvil.exitCode}:\n${indent(redact(anvilLog.text))}`);
      if (await ping()) return;
    }
    throw new Abort(`anvil did not answer within 120 s:\n${indent(redact(anvilLog.text))}`);
  })();
  await Promise.race([ready, spawnError]);
  must((await fork.getChainId()) === BSC_CHAIN_ID, 'the fork keeps chain id 56');
  must((await fork.getBlockNumber()) === forkBlock, `anvil forks BSC at block ${forkBlock} (head ${head} minus ${FORK_DEPTH})`);
  const forkTs = (await fork.getBlock()).timestamp;

  // 2 ── the Safe stand-in and the deployer
  section('2. A stand-in Safe and a funded deployer');
  must((await codeAt(SAFE)) === '0x', `${SAFE} has no code on BSC, so it can stand in for the Safe`);
  must((await read(AGENT_ID_REGISTRY, REGISTRY_ABI, 'balanceOf', [SAFE])) === 0n, 'the stand-in Safe holds no Agent ID');
  // Deploy.s.sol refuses a Safe without code; one STOP byte is enough to be a contract here.
  await rpc('anvil_setCode', [SAFE, '0x00']);
  await rpc('anvil_impersonateAccount', [SAFE]);
  await rpc('anvil_setBalance', [SAFE, toHex(parseUnits('1', 18))]);
  // anvil's dev keys are public, and on BSC this account carries an EIP-7702 delegation someone
  // else set. Cleared on the fork so the deployer is a plain account, as the real one will be.
  const deployerCode = await codeAt(DEPLOYER);
  if (deployerCode !== '0x') {
    console.log(`  note: on BSC the deployer ${DEPLOYER} has code ${deployerCode.slice(0, 48)} (a 7702 delegation on a public test key); cleared on the fork`);
    await rpc('anvil_setCode', [DEPLOYER, '0x']);
  }
  await rpc('anvil_setBalance', [DEPLOYER, toHex(parseUnits('10', 18))]);
  must((await codeAt(SAFE)) !== '0x', 'the Safe stand-in has code and is impersonated, with 1 BNB for gas');
  must((await fork.getBalance({ address: DEPLOYER })) === parseUnits('10', 18) && (await codeAt(DEPLOYER)) === '0x', `the deployer ${DEPLOYER} is a plain account with 10 BNB for gas`);

  // 3 ── deploy
  section('3. Deploy with the unmodified Deploy.s.sol');
  const guards = [join(CONTRACTS, 'broadcast', 'Deploy.s.sol', String(BSC_CHAIN_ID)), join(CONTRACTS, 'cache', 'Deploy.s.sol', String(BSC_CHAIN_ID))].map(guard);
  const forgeDir = join(tmp, 'forge');
  // Nothing from the caller's environment that could pick a wallet, a keystore, a profile or a
  // node: no ETH_* and no FOUNDRY_* variable reaches forge except the ones set here.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ETH_|FOUNDRY_|DAPP_)/i.test(k)));
  const forgeEnv = {
    ...inherited,
    FLOATLINE_SAFE: SAFE,
    // Forge's broadcast record, its sensitive-values cache and the build all go to the temporary
    // folder, so nothing the real deploy reads or writes under contracts/ changes.
    FOUNDRY_BROADCAST: join(forgeDir, 'broadcast'),
    FOUNDRY_CACHE_PATH: join(forgeDir, 'cache'),
    FOUNDRY_OUT: join(forgeDir, 'out'),
    // Forge forks the fork to simulate, and would otherwise keep that state in ~/.foundry/cache.
    FOUNDRY_NO_STORAGE_CACHING: 'true',
  };
  const forgeArgs = ['script', 'script/Deploy.s.sol', '--rpc-url', FORK, '--broadcast', '--unlocked', '--sender', DEPLOYER];
  console.log(`  $ FLOATLINE_SAFE=${SAFE} forge ${forgeArgs.join(' ')}`);
  const forge = await run(tool('forge'), forgeArgs, { cwd: CONTRACTS, env: forgeEnv });
  const logsAt = forge.out.indexOf('== Logs ==');
  console.log(indent(forge.code === 0 && logsAt >= 0 ? forge.out.slice(logsAt) : forge.out.split(/\r?\n/).slice(-80).join('\n')));
  for (const g of guards) check(g.unchanged(), `${relative(ROOT, g.dir).split('\\').join('/')}/ is untouched (the real deploy's record)`);
  must(forge.code === 0, 'forge script Deploy.s.sol --broadcast succeeds against the fork');
  const runFile = join(forgeDir, 'broadcast', 'Deploy.s.sol', String(BSC_CHAIN_ID), 'run-latest.json');
  must(existsSync(runFile), 'forge wrote its broadcast record to the temporary folder');
  const record = JSON.parse(readFileSync(runFile, 'utf8'));
  const creates = record.transactions.filter((t) => t.transactionType === 'CREATE');
  const created = Object.fromEntries(creates.map((t) => [t.contractName, t]));
  must(creates.length === 2 && created.JobVault && created.FloatPool, 'the broadcast holds exactly two creations: JobVault and FloatPool');
  const vault = getAddress(created.JobVault.contractAddress);
  const pool = getAddress(created.FloatPool.contractAddress);
  const receipts = await Promise.all(creates.map((t) => fork.getTransactionReceipt({ hash: t.hash })));
  must(
    receipts.every((rc, i) => rc.status === 'success' && same(rc.from, DEPLOYER) && same(rc.contractAddress, creates[i].contractAddress)),
    `both creations mined from the deployer: JobVault ${vault}, FloatPool ${pool}`,
  );
  const deploymentBlock = receipts.reduce((min, r) => (r.blockNumber < min ? r.blockNumber : min), receipts[0].blockNumber);
  console.log(`  deployment block ${deploymentBlock}`);

  const out = (name) => JSON.parse(readFileSync(join(forgeDir, 'out', `${name}.sol`, `${name}.json`), 'utf8')).abi;
  const vaultAbi = out('JobVault');
  const poolAbi = out('FloatPool');
  errorAbi = [...vaultAbi, ...poolAbi].filter((x) => x.type === 'error');

  const checkArgs = ['--vault', vault, '--pool', pool, '--safe', SAFE, '--rpc', FORK];
  let r = await npmRun('check:deployment', [...checkArgs, '--stage', 'deployed']);
  must(r.code === 0, 'npm run check:deployment --stage deployed: every check PASS (paused, unwired, the Safe as admin)');

  // 4 ── the seed
  section('4. 60 USDT for the Safe');
  const seed = parseUnits(SEED, 18);
  const slot = await setUsdt(SAFE, seed);
  must((await balanceOf(SAFE)) === seed, `the Safe holds ${usdt(seed)} of the real BSC USDT on the fork (balance mapping at slot ${slot})`);

  // 5 ── the holders
  section('5. Two real Agent ID holders');
  const { customer, operator } = await pickHolders(forkBlock);
  for (const [role, h] of [['customer', customer], ['operator', operator]]) {
    must(usableHolder(h), `${role} ${h.address} holds an Agent ID at block ${forkBlock}: balance ${h.balance}, handle "${h.handle}"`);
  }
  must((await read(AGENT_ID_REGISTRY, REGISTRY_ABI, 'balanceOf', [NON_HOLDER])) === 0n, `the non-holder ${NON_HOLDER} holds no Agent ID`);
  const opId = await read(pool, poolAbi, 'agentIdOf', [operator.address]);
  const custId = await read(pool, poolAbi, 'agentIdOf', [customer.address]);
  check(
    opId === BigInt(keccak256(toBytes(operator.handle))) && custId === BigInt(keccak256(toBytes(customer.handle))) && opId !== custId,
    'FloatPool reads each Agent ID from the real registry as keccak256(handle), and they differ',
  );

  // 6 ── the Safe batches
  section('6. Safe batches A and B, from their JSON files');
  const batchDir = join(tmp, 'safe-batches');
  const batchArgs = ['--safe', SAFE, '--vault', vault, '--pool', pool, '--customers', customer.address, '--seed', SEED, '--rpc-env', FORK_RPC_ENV, '--out', batchDir];
  r = await npmRun('safe:batches', batchArgs);
  must(r.code === 0, 'npm run safe:batches runs its on-chain checks and writes batch-a.json and batch-b.json');
  r = await npmRun('safe:batches', [...batchArgs, '--verify']);
  check(r.code === 0, "a second signer's --verify accepts both files");
  const fileA = JSON.parse(readFileSync(join(batchDir, 'batch-a.json'), 'utf8'));
  const fileB = JSON.parse(readFileSync(join(batchDir, 'batch-b.json'), 'utf8'));
  const ctx = { vault, pool, usdt: BSC_USDT };
  const stepsA = fileA.transactions.map((tx) => decodeStep(tx, ctx));
  const stepsB = fileB.transactions.map((tx) => decodeStep(tx, ctx));
  must(
    stepsA.map((s) => s?.functionName).join(',') === 'wireFloatPool,wireJobVault,setCaps,setMaxJobPayment,grantAdvanceEligibleCustomer',
    'batch A is wireFloatPool, wireJobVault, setCaps, setMaxJobPayment, grantAdvanceEligibleCustomer(customer)',
  );
  must(stepsB.map((s) => s?.functionName).join(',') === 'setPaused,approve,deposit,setPaused', 'batch B is pool.setPaused(false), approve, deposit, vault.setPaused(false)');
  const problems = approvalProblems(stepsB, { pool, safe: SAFE, seed });
  must(problems.length === 0, `batch B approves the pool for exactly ${usdt(seed)}, once, and deposits all of it${problems.length ? `: ${problems.join('; ')}` : ''}`);

  const names = { [SAFE]: 'the Safe', [vault]: 'JobVault', [pool]: 'FloatPool', [BSC_USDT]: 'USDT', [customer.address]: 'customer' };
  const sendBatch = async (label, file, steps) => {
    for (const [i, tx] of file.transactions.entries()) {
      const rc = await send(SAFE, tx.to, tx.data, `batch ${label} transaction ${i + 1}`);
      console.log(`  ${label}${i + 1}. ${steps[i].contract}.${describeStep(steps[i], names)}  (block ${rc.blockNumber}, gas ${rc.gasUsed})`);
    }
    check(true, `the Safe sent all ${file.transactions.length} batch ${label} transactions exactly as written in the file`);
  };
  const checkWith = ['--vault', vault, '--pool', pool, '--safe', SAFE, '--customers', customer.address, '--seed', SEED, '--rpc', FORK];
  await sendBatch('A', fileA, stepsA);
  r = await npmRun('check:deployment', [...checkWith, '--stage', 'wired']);
  must(r.code === 0, 'npm run check:deployment --stage wired: every check PASS after batch A');
  await sendBatch('B', fileB, stepsB);
  r = await npmRun('check:deployment', [...checkWith, '--stage', 'live']);
  must(r.code === 0, 'npm run check:deployment --stage live: every check PASS after batch B');
  check((await balanceOf(SAFE)) === 0n && (await balanceOf(pool)) === seed, `the whole seed moved: the Safe holds 0 USDT, the pool ${usdt(seed)}`);

  // 7 ── one job, end to end
  section('7. One posted job, end to end, between the two holders');
  for (const h of [customer, operator]) {
    await rpc('anvil_impersonateAccount', [h.address]);
    await rpc('anvil_setBalance', [h.address, toHex(parseUnits('1', 18))]);
  }
  const customerHad = await balanceOf(customer.address);
  await setUsdt(customer.address, customerHad + PRICE);
  must((await balanceOf(customer.address)) === customerHad + PRICE, `the customer holds ${usdt(PRICE)} more than on BSC, the same way as the Safe`);

  const rules = Object.fromEntries(
    await Promise.all(
      ['GROWTH_BPS', 'CAP_BPS', 'LIMIT_STEP', 'MAX_ID_LIMIT', 'MIN_CREDIT_PRINCIPAL', 'FEE_BPS', 'RESERVE_CUT_BPS'].map(async (n) => [n, BigInt(await read(pool, poolAbi, n))]),
    ),
  );
  const creditBefore = await read(pool, poolAbi, 'creditOf', [operator.address]);
  console.log(
    `  operator credit before: rate ${creditBefore.rateBps} bps, limit ${usdt(creditBefore.grossLimit)}, headroom ${usdt(creditBefore.headroom)}, credited repayments ${creditBefore.creditedRepayments}`,
  );

  const terms = `Floatline launch rehearsal, BSC fork block ${forkBlock}. Deliver a one-paragraph summary of the fork's starting state. Price 3 USDT.`;
  const termsHash = keccak256(toBytes(terms));
  const deliveryHash = keccak256(toBytes(`Delivered for the rehearsal at block ${forkBlock}.`));
  const salt = keccak256(toBytes(`floatline rehearsal ${forkBlock}`));
  const deadline = (await fork.getBlock()).timestamp + 48n * 3600n;

  await call(customer.address, BSC_USDT, ERC20, 'approve', [vault, PRICE], 'customer approve');
  must((await allowance(customer.address, vault)) === PRICE, `the customer approves JobVault for exactly the price, ${usdt(PRICE)}`);
  const expectedId = await read(vault, vaultAbi, 'derivePostedJobId', [customer.address, salt]);
  let rc = await call(customer.address, vault, vaultAbi, 'postJob', [salt, PRICE, BUDGET, termsHash, deadline]);
  const jobId = parseEventLogs({ abi: vaultAbi, logs: rc.logs, eventName: 'JobPosted' })[0]?.args.jobId;
  must(jobId === expectedId, `postJob escrows ${usdt(PRICE)} and posts job ${jobId}`);
  check((await allowance(customer.address, vault)) === 0n && (await balanceOf(vault)) === PRICE, "the customer's allowance is spent to 0 and JobVault holds the price");

  await call(operator.address, vault, vaultAbi, 'claimJob', [jobId, termsHash]);
  must(STATUS[await read(vault, vaultAbi, 'jobStatus', [jobId])] === 'Funded', 'the operator claims it with the terms hash it checked; the job is Funded');

  // The pool advances only on a Funded job, so the advance comes before startWork.
  const [quoted, quotedFee, quotedRate] = await read(pool, poolAbi, 'quoteAdvance', [jobId]);
  const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
  const principal = min((PRICE * BigInt(creditBefore.rateBps)) / 10_000n, creditBefore.headroom, MAX_ADVANCE, BUDGET);
  const fee = (principal * rules.FEE_BPS) / 10_000n;
  check(
    quoted === principal && quotedFee === fee && quotedRate === creditBefore.rateBps,
    `quoteAdvance follows the rules: min(price x ${creditBefore.rateBps} bps, headroom, maxAdvance, budget) = ${usdt(principal)}, fee ${usdt(fee)}`,
  );
  const opBefore = await balanceOf(operator.address);
  rc = await call(operator.address, pool, poolAbi, 'requestAdvance', [jobId]);
  const issued = parseEventLogs({ abi: poolAbi, logs: rc.logs, eventName: 'AdvanceIssued' })[0]?.args;
  must(issued?.principal === principal && (await balanceOf(operator.address)) === opBefore + principal, `requestAdvance pays the operator ${usdt(principal)} from the pool`);

  await call(operator.address, vault, vaultAbi, 'startWork', [jobId]);
  await call(operator.address, vault, vaultAbi, 'submitDelivery', [jobId, deliveryHash]);
  must(STATUS[await read(vault, vaultAbi, 'jobStatus', [jobId])] === 'Delivered', 'startWork, then submitDelivery: the job is Delivered');

  const opBeforeSettle = await balanceOf(operator.address);
  rc = await call(customer.address, vault, vaultAbi, 'acceptDelivery', [jobId]);
  const settleBlock = rc.blockNumber;
  must(STATUS[await read(vault, vaultAbi, 'jobStatus', [jobId])] === 'Accepted', `the customer accepts the delivery (block ${settleBlock}, tx ${rc.transactionHash})`);

  const transfers = parseEventLogs({ abi: ERC20, logs: rc.logs.filter((l) => same(l.address, BSC_USDT)), eventName: 'Transfer' });
  const repaid = principal + fee;
  const net = PRICE - repaid;
  for (const t of transfers) console.log(`  log ${t.logIndex}: USDT ${t.args.from} -> ${t.args.to}  ${usdt(t.args.value)}`);
  check(
    transfers.length === 2 &&
      same(transfers[0].args.from, vault) && same(transfers[0].args.to, pool) && transfers[0].args.value === repaid &&
      same(transfers[1].args.from, vault) && same(transfers[1].args.to, operator.address) && transfers[1].args.value === net &&
      transfers[0].logIndex < transfers[1].logIndex,
    `in the acceptDelivery receipt the pool's repayment (${usdt(repaid)}) comes before the operator's ${usdt(net)}`,
  );
  check((await balanceOf(operator.address)) === opBeforeSettle + net, `the operator received ${usdt(principal)} early and ${usdt(net)} at settlement, ${usdt(principal + net)} in all`);

  // Credit: an accepted repayment of at least MIN_CREDIT_PRINCIPAL, with no earlier credit for this pair.
  const creditAfter = await read(pool, poolAbi, 'creditOf', [operator.address]);
  const credited = principal >= rules.MIN_CREDIT_PRINCIPAL;
  const rateAfter = credited ? min(BigInt(creditBefore.rateBps) + rules.GROWTH_BPS, rules.CAP_BPS) : BigInt(creditBefore.rateBps);
  const limitAfter = credited ? min(creditBefore.grossLimit + rules.LIMIT_STEP, rules.MAX_ID_LIMIT) : creditBefore.grossLimit;
  check(
    BigInt(creditAfter.rateBps) === rateAfter &&
      creditAfter.grossLimit === limitAfter &&
      creditAfter.creditedRepayments === creditBefore.creditedRepayments + (credited ? 1 : 0) &&
      creditAfter.outstanding === 0n &&
      creditAfter.headroom === limitAfter,
    `operator credit moved as FloatPool's rules say: rate ${creditBefore.rateBps} -> ${creditAfter.rateBps} bps, limit ${usdt(creditBefore.grossLimit)} -> ${usdt(creditAfter.grossLimit)}, nothing outstanding`,
  );
  const toReserve = (fee * rules.RESERVE_CUT_BPS) / 10_000n;
  check(
    (await read(pool, poolAbi, 'totalAssets')) === seed + fee - toReserve &&
      (await read(pool, poolAbi, 'reserve')) === toReserve &&
      (await read(pool, poolAbi, 'totalOutstanding')) === 0n &&
      (await balanceOf(pool)) === seed + fee,
    `the pool's books match: advance repaid, nothing outstanding, the ${usdt(fee)} fee booked with ${usdt(toReserve)} to the reserve`,
  );
  check((await balanceOf(vault)) === 0n && (await read(vault, vaultAbi, 'totalEscrowed')) === 0n, 'JobVault holds nothing and has nothing escrowed');
  const allowances = [
    ['the Safe to FloatPool', await allowance(SAFE, pool)],
    ['the customer to JobVault', await allowance(customer.address, vault)],
    ['JobVault to FloatPool', await allowance(vault, pool)],
  ];
  check(allowances.every(([, v]) => v === 0n), `every USDT allowance used is back to 0 (${allowances.map(([n, v]) => `${n} ${usdt(v)}`).join(', ')})`);

  // A wallet with no Agent ID is refused, with the error the contracts name.
  for (const [label, address, abi, fn, args] of [
    ['JobVault.postJob', vault, vaultAbi, 'postJob', [salt, PRICE, BUDGET, termsHash, deadline]],
    ['JobVault.createJob', vault, vaultAbi, 'createJob', [salt, customer.address, NON_HOLDER, PRICE, BUDGET, termsHash, deadline]],
    ['FloatPool.requestAdvance', pool, poolAbi, 'requestAdvance', [jobId]],
  ]) {
    const rev = await revertOf(NON_HOLDER, address, abi, fn, args);
    check(rev?.name === 'AgentIdRequired' && same(rev.args[0], NON_HOLDER), `${label} from a non-holder reverts ${rev ? `${rev.name}(${rev.args.join(', ')})` : '(it did not revert)'}`);
  }

  // The indexer stays INDEX_CONFIRMATIONS (2) blocks behind the head; mine past that.
  await rpc('anvil_mine', ['0x3']);

  // 8 ── the API
  section('8. The backend API, indexing the fork');
  const apiDir = join(tmp, 'api');
  mkdirSync(apiDir, { recursive: true });
  const config = JSON.parse(readFileSync(join(ROOT, 'skills', 'floatline', 'config.json'), 'utf8'));
  Object.assign(config, { rpcUrls: [FORK], logsRpcUrls: [], jobVault: vault, floatPool: pool, deploymentBlock: Number(deploymentBlock) });
  const configPath = join(apiDir, 'config.json');
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const apiEnv = { ...process.env };
  // Nothing from the shell may point the API anywhere but the fork and this config.
  for (const k of ['FLOATLINE_RPC_URL', 'FLOATLINE_LOGS_RPC_URL', 'TEAM_ADDRESSES', 'MERCHANT_ADDRESS', 'INDEX_CONFIRMATIONS', 'GATE_TARGET', 'CACHE_MS']) delete apiEnv[k];
  Object.assign(apiEnv, {
    FLOATLINE_CONFIG: configPath,
    DB_PATH: join(apiDir, 'floatline.sqlite'),
    PORT: String(API_PORT),
    WINDOW_START: new Date(Number(forkTs - 3600n) * 1000).toISOString(),
    WINDOW_END: new Date(Number(forkTs + 30n * 86400n) * 1000).toISOString(),
    LOG_CANARY: 'false',
    SYNC_INTERVAL_MS: '1000',
  });
  const api = spawn(process.execPath, [join(BACKEND, 'src', 'server.mjs')], { cwd: BACKEND, env: apiEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(api);
  const apiLog = tail(api);
  let health = null;
  for (const until = Date.now() + 120_000; Date.now() < until; await sleep(500)) {
    if (api.exitCode !== null) break;
    try {
      health = (await getJson('/health')).body;
      if (health.index?.indexedThrough >= Number(settleBlock)) break;
    } catch {}
  }
  if (!(health?.index?.indexedThrough >= Number(settleBlock))) {
    console.log(indent(redact(apiLog.text)));
    throw new Abort(`the API did not index through block ${settleBlock} within 120 s (${health ? JSON.stringify(health.index) : 'no answer'})`);
  }
  check(health.chainId === BSC_CHAIN_ID && health.contractsDeployed, `src/server.mjs on ${API} indexed the fork through block ${health.index.indexedThrough}`);

  const gate = (await getJson('/api/gate')).body;
  const counted = (gate.holders ?? []).map((h) => getAddress(h.address));
  const expected = [customer.address, operator.address];
  console.log(`  /api/gate: count ${gate.count}, holders ${(gate.holders ?? []).map((h) => `${h.address} (${h.agentId})`).join(', ')}, senders without an Agent ID ${gate.sendersWithoutAgentId}`);
  check(
    gate.count === 2 && counted.length === 2 && expected.every((a) => counted.includes(a)) && !counted.includes(SAFE) && gate.sendersWithoutAgentId === 1,
    '/api/gate counts exactly the 2 holders; the Safe sent transactions too but holds no Agent ID, so it is not counted',
  );
  const jobs = (await getJson('/api/jobs')).body;
  const listed = (jobs.jobs ?? []).find((j) => j.jobId.toLowerCase() === jobId.toLowerCase());
  check(jobs.total === 1 && listed?.status === 'Accepted', `/api/jobs lists the job as ${listed?.status ?? 'missing'}`);
  const detail = (await getJson(`/api/jobs/${jobId}`)).body;
  const tr = detail.receipt?.transfers ?? [];
  console.log(`  /api/jobs/${jobId.slice(0, 10)}..: receipt ${tr.map((t) => `${t.order}. ${t.toLabel} ${t.amount.usdt}`).join(', ')}; credit change ${JSON.stringify(detail.creditChange)}`);
  check(detail.receipt?.poolPaidFirst === true, '/api/jobs/<id> receipt has poolPaidFirst: true');
  check(
    detail.settlement?.creditEarned === true && detail.creditChange?.beforeBps === Number(creditBefore.rateBps) && detail.creditChange?.afterBps === Number(creditAfter.rateBps),
    `/api/jobs/<id> shows the repayment credited and the rate move ${creditBefore.rateBps} -> ${creditAfter.rateBps} bps`,
  );
  await stop(api);
  check(api.exitCode !== null || api.signalCode !== null, 'the API is stopped');
}

function summary(aborted) {
  const failed = results.filter((r) => !r.ok);
  console.log('\n== Summary ==');
  let last = null;
  for (const r of results) {
    if (r.stage !== last) console.log(`  ${(last = r.stage)}`);
    console.log(`    ${r.ok ? 'PASS' : 'FAIL'}  ${r.what}`);
  }
  if (aborted) console.log(`\n  STOPPED in "${stage}": ${aborted}`);
  if (relay) console.log(`\n  BSC was only read: ${relay.stats.forwarded} requests passed to ${UPSTREAM_LABEL}, ${relay.stats.answered} hash lookups answered by the relay, ${relay.stats.refused} sends or signatures refused.`);
  const pass = failed.length === 0 && !aborted;
  console.log(`\n${results.length - failed.length} of ${results.length} checks PASS. Rehearsal ${pass ? 'PASS' : 'FAIL'}.`);
  if (tmp && KEEP_TEMP) console.log(`Temporary files kept in ${tmp}`);
  return pass;
}

let aborted = null;
try {
  await main();
} catch (err) {
  aborted = err instanceof Abort ? err.message : redact(String(err?.shortMessage ?? err?.stack ?? err));
}
await Promise.all([...children].map(stop));
process.exit(summary(aborted) ? 0 : 1);
