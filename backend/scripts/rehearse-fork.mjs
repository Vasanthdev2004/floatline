// Launch day, rehearsed end to end on a BSC mainnet fork, as one re-runnable command.
//
//   npm run rehearse:fork        # needs Foundry (anvil and forge) and `npm install` here
//
// In order, the way the team will do it on mainnet:
//   1. anvil forks BSC a few blocks behind the head (chain id stays 56)
//   2. a stand-in Safe (an address given code and impersonated) and a funded deployer
//   3. the unmodified contracts/script/Deploy.s.sol, broadcast to the fork: one JobVault
//   4. two real Agent ID holders, one as the customer and one as the operator
//   5. `npm run safe:batches`, its two transactions sent from the Safe exactly as written
//      (setMaxJobPayment(5 USDT), then setPaused(false)), and `npm run check:deployment` after
//      each (stage capped, then live)
//   6. one posted job between the two holders: exact approve, postJob, claimJob, requestAdvance,
//      declineAdvance with a suggestion, requestAdvance again at the suggestion, releaseAdvance,
//      startWork, submitDelivery, acceptDelivery; then every USDT movement, the credit and
//      every allowance
//   7. the backend API (src/server.mjs) indexing the fork: the gate, the job, its negotiation
//      thread and its credit change
//   8. a PASS / FAIL summary; exit 1 on any FAIL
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
// small relay in this process (see startRelay) that refuses every eth_send*, eth_sign*,
// personal_* and wallet_* call, and every transaction goes to the local fork, from accounts
// anvil impersonates. Forge's broadcast, cache and build files go to a temporary folder, so
// contracts/broadcast/Deploy.s.sol/56/, where the real deploy records its address, is never
// written; it is checked after forge runs and a change is reported as a FAIL, never repaired by
// deleting or copying files. Forge gets no ETH_*, FOUNDRY_* or DAPP_* variable from the caller's
// shell, so no keystore, sender or profile set there can reach it. anvil and the API are stopped
// and the temporary folder removed when the script exits, however it exits.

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
  MAX_JOB_PAYMENT,
  USDT_READ_ABI,
  REGISTRY_ABI,
  decodeStep,
  planProblems,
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

// The smoke job of docs/MAINNET.md: a 3.00 job; the operator asks for the whole cap, the customer
// declines and suggests 1.00, the operator asks again at 1.00 and the customer releases it.
const PRICE = parseUnits('3', 18);
const BUDGET = PRICE;
const SUGGESTED = parseUnits('1', 18);
const STATUS = ['Created', 'Funded', 'InProgress', 'Delivered', 'Accepted', 'Refunded', 'Cancelled', 'Posted'];
// A move with no note carries a zero note hash.
const ZERO_HASH = `0x${'0'.repeat(64)}`;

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
  return { status: res.status, body: await res.json().catch(() => null) };
}

/// The USDT transfers in a receipt, in log order.
function usdtTransfers(receipt) {
  return parseEventLogs({ abi: ERC20, logs: receipt.logs.filter((l) => same(l.address, BSC_USDT)), eventName: 'Transfer' });
}
const showTransfers = (list, names) => list.map((t) => `${names[getAddress(t.args.from)] ?? t.args.from} -> ${names[getAddress(t.args.to)] ?? t.args.to} ${usdt(t.args.value)}`).join(', ') || 'none';

/// A note file in the canonical form of docs/design/customer-advances.md section 9: keys in this
/// order, no whitespace, UTF-8. Its keccak256 goes into the move's transaction.
function noteFile({ jobId, move, askNo, amount, suggested, text }) {
  const two = (wei) => `${wei / 10n ** 18n}.${String((wei % 10n ** 18n) / 10n ** 16n).padStart(2, '0')}`;
  const note = { floatlineNote: 1, jobId, move, askNo, amountUSDT: two(amount) };
  if (suggested) note.suggestedUSDT = two(suggested);
  note.text = text;
  const bytes = Buffer.from(JSON.stringify(note), 'utf8');
  return { bytes, hash: keccak256(bytes) };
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
  // node: no ETH_*, FOUNDRY_* or DAPP_* variable reaches forge except the ones set here.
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
  const creates = record.transactions.filter((t) => /^CREATE2?$/.test(t.transactionType));
  must(creates.length === 1 && creates[0].contractName === 'JobVault', `the broadcast holds exactly one creation, JobVault (found: ${creates.map((t) => t.contractName).join(', ') || 'none'})`);
  const vault = getAddress(creates[0].contractAddress);
  const deployReceipt = await fork.getTransactionReceipt({ hash: creates[0].hash });
  must(
    deployReceipt.status === 'success' && same(deployReceipt.from, DEPLOYER) && same(deployReceipt.contractAddress, vault),
    `JobVault ${vault} mined from the deployer`,
  );
  const deploymentBlock = deployReceipt.blockNumber;
  console.log(`  deployment block ${deploymentBlock}`);

  const vaultAbi = JSON.parse(readFileSync(join(forgeDir, 'out', 'JobVault.sol', 'JobVault.json'), 'utf8')).abi;
  errorAbi = vaultAbi.filter((x) => x.type === 'error');
  const v = (functionName, args = []) => read(vault, vaultAbi, functionName, args);
  const events = (rc, eventName) => parseEventLogs({ abi: vaultAbi, logs: rc.logs.filter((l) => same(l.address, vault)), eventName });

  const checkArgs = ['--vault', vault, '--safe', SAFE, '--rpc', FORK];
  let r = await npmRun('check:deployment', [...checkArgs, '--stage', 'deployed']);
  must(r.code === 0, 'npm run check:deployment --stage deployed: every check PASS (paused, no job cap, the Safe as admin)');

  // 4 ── the holders
  section('4. Two real Agent ID holders');
  const { customer, operator } = await pickHolders(forkBlock);
  for (const [role, h] of [['customer', customer], ['operator', operator]]) {
    must(usableHolder(h), `${role} ${h.address} holds an Agent ID at block ${forkBlock}: balance ${h.balance}, handle "${h.handle}"`);
  }
  must((await read(AGENT_ID_REGISTRY, REGISTRY_ABI, 'balanceOf', [NON_HOLDER])) === 0n, `the non-holder ${NON_HOLDER} holds no Agent ID`);
  const opId = await v('agentIdOf', [operator.address]);
  const custId = await v('agentIdOf', [customer.address]);
  check(
    opId === BigInt(keccak256(toBytes(operator.handle))) && custId === BigInt(keccak256(toBytes(customer.handle))) && opId !== custId,
    'JobVault reads each Agent ID from the real registry as keccak256(handle), and they differ',
  );

  // 5 ── the two Safe transactions
  section('5. The two Safe transactions, from their JSON files');
  const batchDir = join(tmp, 'safe-batches');
  const batchArgs = ['--safe', SAFE, '--vault', vault, '--rpc-env', FORK_RPC_ENV, '--out', batchDir];
  r = await npmRun('safe:batches', batchArgs);
  must(r.code === 0, 'npm run safe:batches runs its on-chain checks and writes 1-setMaxJobPayment.json and 2-setPaused-false.json');
  r = await npmRun('safe:batches', [...batchArgs, '--verify']);
  check(r.code === 0, "a second signer's --verify accepts both files");
  const files = ['1-setMaxJobPayment.json', '2-setPaused-false.json'].map((f) => JSON.parse(readFileSync(join(batchDir, f), 'utf8')));
  const ctx = { vault };
  const steps = files.map((f) => f.transactions.map((tx) => decodeStep(tx, ctx)));
  must(
    steps[0].length === 1 && steps[0][0]?.functionName === 'setMaxJobPayment' && steps[0][0].args[0] === MAX_JOB_PAYMENT,
    `file 1 is exactly JobVault.setMaxJobPayment(${MAX_JOB_PAYMENT}), the ${usdt(MAX_JOB_PAYMENT)} job cap`,
  );
  must(steps[1].length === 1 && steps[1][0]?.functionName === 'setPaused' && steps[1][0].args[0] === false, 'file 2 is exactly JobVault.setPaused(false)');
  const problems = planProblems(files.flatMap((f) => f.transactions), ctx);
  must(problems.length === 0, `neither file approves anything, calls anything but the vault, or sends value${problems.length ? `: ${problems.join('; ')}` : ''}`);

  const names = { [SAFE]: 'the Safe', [vault]: 'JobVault', [BSC_USDT]: 'USDT', [customer.address]: 'customer', [operator.address]: 'operator' };
  const sendFile = async (n, file, decoded) => {
    const [tx] = file.transactions;
    const rc = await send(SAFE, tx.to, tx.data, `Safe transaction ${n}`);
    console.log(`  ${n}. ${decoded[0].contract}.${describeStep(decoded[0], names)}  (block ${rc.blockNumber}, gas ${rc.gasUsed})`);
    check(true, `the Safe sent transaction ${n} exactly as written in the file`);
  };
  await sendFile(1, files[0], steps[0]);
  r = await npmRun('check:deployment', [...checkArgs, '--stage', 'capped']);
  must(r.code === 0, 'npm run check:deployment --stage capped: every check PASS after transaction 1');
  await sendFile(2, files[1], steps[1]);
  r = await npmRun('check:deployment', [...checkArgs, '--stage', 'live']);
  must(r.code === 0, 'npm run check:deployment --stage live: every check PASS after transaction 2');
  check((await balanceOf(SAFE)) === 0n && (await allowance(SAFE, vault)) === 0n, 'the Safe holds no USDT and approved nothing: the setup moved no money');

  // 6 ── one job, end to end
  section('6. One posted job, end to end, between the two holders');
  for (const h of [customer, operator]) {
    await rpc('anvil_impersonateAccount', [h.address]);
    await rpc('anvil_setBalance', [h.address, toHex(parseUnits('1', 18))]);
  }
  const customerHad = await balanceOf(customer.address);
  const operatorHad = await balanceOf(operator.address);
  await setUsdt(customer.address, customerHad + PRICE);
  must((await balanceOf(customer.address)) === customerHad + PRICE, `the customer holds ${usdt(PRICE)} more than on BSC (its USDT balance slot written on the fork)`);

  const rules = Object.fromEntries(
    await Promise.all(
      ['BASE_BPS', 'GROWTH_BPS', 'PENALTY_BPS', 'FLOOR_BPS', 'CAP_BPS', 'LIMIT_STEP', 'MAX_ID_LIMIT', 'MIN_CREDIT_PRINCIPAL', 'MIN_RELEASE_BPS', 'MIN_ADVANCE'].map(async (n) => [n, BigInt(await v(n))]),
    ),
  );
  const creditBefore = await v('creditOf', [operator.address]);
  console.log(
    `  operator credit before: rate ${creditBefore.rateBps} bps, limit ${usdt(creditBefore.grossLimit)}, headroom ${usdt(creditBefore.headroom)}, credited ${creditBefore.creditedRepayments}`,
  );

  const terms = `Floatline launch rehearsal, BSC fork block ${forkBlock}. Deliver a one-paragraph summary of the fork's starting state. Price 3 USDT.`;
  const termsHash = keccak256(toBytes(terms));
  const deliveryHash = keccak256(toBytes(`Delivered for the rehearsal at block ${forkBlock}.`));
  const salt = keccak256(toBytes(`floatline rehearsal ${forkBlock}`));
  const deadline = (await fork.getBlock()).timestamp + 48n * 3600n;

  // The vault takes only an allowance of exactly the price: one unit more is refused.
  await call(customer.address, BSC_USDT, ERC20, 'approve', [vault, PRICE + 1n], 'customer approve, one unit too many');
  const over = await revertOf(customer.address, vault, vaultAbi, 'postJob', [salt, PRICE, BUDGET, termsHash, deadline]);
  check(
    over?.name === 'AllowanceNotExact' && over.args[0] === PRICE + 1n && over.args[1] === PRICE,
    `postJob with an allowance one unit above the price reverts ${over ? `${over.name}(${over.args.join(', ')})` : '(it did not revert)'}`,
  );
  await call(customer.address, BSC_USDT, ERC20, 'approve', [vault, PRICE], 'customer approve');
  must((await allowance(customer.address, vault)) === PRICE, `the customer approves JobVault for exactly the price, ${usdt(PRICE)}`);
  const expectedId = await v('derivePostedJobId', [customer.address, salt]);
  let rc = await call(customer.address, vault, vaultAbi, 'postJob', [salt, PRICE, BUDGET, termsHash, deadline]);
  const jobId = events(rc, 'JobPosted')[0]?.args.jobId;
  must(jobId === expectedId, `postJob escrows ${usdt(PRICE)} and posts job ${jobId}`);
  check(
    (await allowance(customer.address, vault)) === 0n && (await balanceOf(vault)) === PRICE && (await v('totalEscrowed')) === PRICE,
    "the customer's allowance is spent to 0, and JobVault holds and has escrowed exactly the price",
  );

  await call(operator.address, vault, vaultAbi, 'claimJob', [jobId, termsHash]);
  must(STATUS[await v('jobStatus', [jobId])] === 'Funded', 'the operator claims it with the terms hash it checked; the job is Funded');

  // The cap: min(price x the record's rate, the Agent ID's headroom, the job's budget).
  const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
  const cap = min((PRICE * BigInt(creditBefore.rateBps)) / 10_000n, creditBefore.headroom, BUDGET);
  let q = await v('releasable', [jobId]);
  check(
    q.cap === cap && q.rateBps === creditBefore.rateBps && q.askBlocker === 0 && q.releaseBlocker === 8,
    `releasable: cap min(price x ${creditBefore.rateBps} bps, headroom, budget) = ${usdt(cap)}; an ask is possible, no ask is open yet`,
  );
  must(cap > SUGGESTED, `the cap ${usdt(cap)} is above the ${usdt(SUGGESTED)} the customer will suggest`);

  const notes = {};
  const vaultHeld = async () => balanceOf(vault);
  // Ask #1, for the whole cap. No money moves.
  notes.ask1 = noteFile({ jobId, move: 'ask', askNo: 1, amount: cap, text: 'Asking for the cap now, to cover the data costs of this job.' });
  rc = await call(operator.address, vault, vaultAbi, 'requestAdvance', [jobId, cap, notes.ask1.hash], 'requestAdvance #1');
  const askTx1 = rc.transactionHash;
  let ev = events(rc, 'AdvanceRequested')[0]?.args;
  check(
    ev?.askNo === 1 && ev.amount === cap && ev.cap === cap && ev.rateBps === creditBefore.rateBps && ev.noteHash === notes.ask1.hash && usdtTransfers(rc).length === 0,
    `ask #1 for ${usdt(cap)}: the event carries the amount, the cap, the rate and the note hash; no USDT moved`,
  );

  // The customer declines and suggests 1.00. No money moves.
  notes.decline = noteFile({ jobId, move: 'decline', askNo: 1, amount: cap, suggested: SUGGESTED, text: 'Not that much yet; I would release 1.00.' });
  rc = await call(customer.address, vault, vaultAbi, 'declineAdvance', [jobId, 1, SUGGESTED, notes.decline.hash], 'declineAdvance #1');
  const declineTx = rc.transactionHash;
  ev = events(rc, 'AdvanceDeclined')[0]?.args;
  let a = await v('advances', [jobId]);
  check(
    ev?.askNo === 1 && ev.asked === cap && ev.suggested === SUGGESTED && a[0] === 0n && a[1] === 0n && usdtTransfers(rc).length === 0 && (await vaultHeld()) === PRICE,
    `the customer declines ask #1 and suggests ${usdt(SUGGESTED)}: the ask is closed, nothing released, no USDT moved`,
  );

  // The operator asks again at the suggestion.
  notes.ask2 = noteFile({ jobId, move: 'ask', askNo: 2, amount: SUGGESTED, text: 'Accepting your suggestion.' });
  rc = await call(operator.address, vault, vaultAbi, 'requestAdvance', [jobId, SUGGESTED, notes.ask2.hash], 'requestAdvance #2');
  const askTx2 = rc.transactionHash;
  ev = events(rc, 'AdvanceRequested')[0]?.args;
  check(ev?.askNo === 2 && ev.amount === SUGGESTED && usdtTransfers(rc).length === 0, `ask #2 for ${usdt(SUGGESTED)}, the customer's suggestion`);
  q = await v('releasable', [jobId]);
  // The smallest release of an ask: max(MIN_ADVANCE, ceil(ask x MIN_RELEASE_BPS / 10000)).
  const quarter = (SUGGESTED * rules.MIN_RELEASE_BPS + 9_999n) / 10_000n;
  const minRelease = quarter > rules.MIN_ADVANCE ? quarter : rules.MIN_ADVANCE;
  check(q.releaseBlocker === 0 && q.minRelease === minRelease && q.maxRelease === SUGGESTED, `releasable: a release of ${usdt(minRelease)} to ${usdt(SUGGESTED)} is possible now`);

  // Only the customer releases, and only against the current ask.
  let rev = await revertOf(customer.address, vault, vaultAbi, 'releaseAdvance', [jobId, 1, SUGGESTED, ZERO_HASH]);
  check(rev?.name === 'StaleAsk', `releasing against ask #1 after ask #2 reverts ${rev ? rev.name : '(it did not revert)'}`);
  rev = await revertOf(operator.address, vault, vaultAbi, 'releaseAdvance', [jobId, 2, SUGGESTED, ZERO_HASH]);
  check(rev?.name === 'NotAuthorized', `the operator cannot release to itself: ${rev ? rev.name : '(it did not revert)'}`);

  // The release: escrow to the operator, from the vault's own balance, in the customer's transaction.
  notes.release = noteFile({ jobId, move: 'release', askNo: 2, amount: SUGGESTED, text: 'Released 1.00 early.' });
  rc = await call(customer.address, vault, vaultAbi, 'releaseAdvance', [jobId, 2, SUGGESTED, notes.release.hash], 'releaseAdvance #2');
  const releaseTx = rc.transactionHash;
  ev = events(rc, 'AdvanceReleased')[0]?.args;
  const releaseMoves = usdtTransfers(rc);
  console.log(`  release receipt: ${showTransfers(releaseMoves, names)}`);
  check(
    releaseMoves.length === 1 && same(releaseMoves[0].args.from, vault) && same(releaseMoves[0].args.to, operator.address) && releaseMoves[0].args.value === SUGGESTED,
    `releaseAdvance moves exactly ${usdt(SUGGESTED)}, JobVault to the operator, and nothing else`,
  );
  check(
    ev?.askNo === 2 && ev.amount === SUGGESTED && ev.cap === cap && ev.rateBps === creditBefore.rateBps,
    `the AdvanceReleased event carries the cap measured before the money moved, ${usdt(cap)}, and the rate`,
  );
  check(
    (await vaultHeld()) === PRICE - SUGGESTED &&
      (await v('totalEscrowed')) === PRICE - SUGGESTED &&
      (await v('idOutstanding', [opId])) === SUGGESTED &&
      (await v('idHeadroom', [opId])) === creditBefore.headroom - SUGGESTED &&
      (await allowance(customer.address, vault)) === 0n,
    `after the release: JobVault holds ${usdt(PRICE - SUGGESTED)}, the operator's ID has ${usdt(SUGGESTED)} outstanding, and no allowance was used`,
  );

  await call(operator.address, vault, vaultAbi, 'startWork', [jobId]);
  await call(operator.address, vault, vaultAbi, 'submitDelivery', [jobId, deliveryHash]);
  must(STATUS[await v('jobStatus', [jobId])] === 'Delivered', 'startWork, then submitDelivery: the job is Delivered');

  rc = await call(customer.address, vault, vaultAbi, 'acceptDelivery', [jobId]);
  const settleBlock = rc.blockNumber;
  must(STATUS[await v('jobStatus', [jobId])] === 'Accepted', `the customer accepts the delivery (block ${settleBlock}, tx ${rc.transactionHash})`);

  const net = PRICE - SUGGESTED;
  const settleMoves = usdtTransfers(rc);
  console.log(`  settlement receipt: ${showTransfers(settleMoves, names)}`);
  check(
    settleMoves.length === 1 && same(settleMoves[0].args.from, vault) && same(settleMoves[0].args.to, operator.address) && settleMoves[0].args.value === net,
    `acceptDelivery moves exactly the rest of the price, ${usdt(net)}, JobVault to the operator, and nothing else`,
  );
  const recorded = events(rc, 'CreditRepaymentRecorded')[0];
  const rateChanged = events(rc, 'RateChanged')[0];
  const settled = events(rc, 'JobSettled')[0]?.args;
  check(
    events(rc, 'AdvanceSettled')[0]?.args.amount === SUGGESTED &&
      recorded?.args.credited === true &&
      rateChanged?.logIndex === recorded.logIndex + 1 &&
      settled?.releasedEarly === SUGGESTED &&
      settled?.operatorNet === net &&
      events(rc, 'SettlementRecorded')[0]?.args.explicitCustomerAcceptance === true,
    'the settlement is credited, RateChanged is the log right after CreditRepaymentRecorded, and JobSettled splits the price into released early plus net',
  );
  check(
    (await balanceOf(operator.address)) === operatorHad + PRICE && (await balanceOf(customer.address)) === customerHad,
    `the operator received ${usdt(SUGGESTED)} early and ${usdt(net)} at settlement, ${usdt(PRICE)} in all; the customer paid exactly ${usdt(PRICE)}`,
  );

  // Credit: rate max(floor, min(cap, base + growth x credited) - penalty x penalties), limit
  // min(max, starter + step x credited). An accepted job with a release of at least 1 USDT, the
  // pair's first, and one of the customer's first three credits granted, moves both.
  const creditAfter = await v('creditOf', [operator.address]);
  const penalties = BigInt(await v('penaltyJobs', [opId]));
  const credited = Number(creditAfter.creditedRepayments);
  const grown = min(rules.BASE_BPS + rules.GROWTH_BPS * BigInt(credited), rules.CAP_BPS);
  const cut = rules.PENALTY_BPS * penalties;
  const rateAfter = grown - cut < rules.FLOOR_BPS || cut > grown ? rules.FLOOR_BPS : grown - cut;
  const limitAfter = min(creditBefore.grossLimit + rules.LIMIT_STEP, rules.MAX_ID_LIMIT);
  check(
    credited === Number(creditBefore.creditedRepayments) + 1 &&
      BigInt(creditAfter.rateBps) === rateAfter &&
      creditAfter.rateBps > creditBefore.rateBps &&
      creditAfter.grossLimit === limitAfter &&
      creditAfter.outstanding === 0n &&
      creditAfter.headroom === limitAfter &&
      rateChanged?.args.newRateBps === creditAfter.rateBps,
    `the operator's credit rose: rate ${creditBefore.rateBps} -> ${creditAfter.rateBps} bps, limit ${usdt(creditBefore.grossLimit)} -> ${usdt(creditAfter.grossLimit)}, nothing outstanding`,
  );
  check(
    (await v('creditsGranted', [custId])) === 1 && (await v('pairCredited', [opId, custId])) === 1 && (await v('repaidJobs', [opId])) === 1,
    "the customer's ID has granted 1 credit, and this pair has used its one credit",
  );
  check(
    (await balanceOf(vault)) === 0n && (await v('totalEscrowed')) === 0n && (await v('totalOutstanding')) === 0n,
    'JobVault holds nothing and has nothing escrowed or outstanding',
  );
  const allowances = [
    ['the customer to JobVault', await allowance(customer.address, vault)],
    ['the Safe to JobVault', await allowance(SAFE, vault)],
    ['JobVault to the operator', await allowance(vault, operator.address)],
    ['JobVault to the customer', await allowance(vault, customer.address)],
  ];
  check(allowances.every(([, x]) => x === 0n), `every USDT allowance is 0 (${allowances.map(([n, x]) => `${n} ${usdt(x)}`).join(', ')})`);

  // A wallet with no Agent ID is refused, with the error the contract names.
  for (const [fn, args] of [
    ['postJob', [salt, PRICE, BUDGET, termsHash, deadline]],
    ['createJob', [salt, customer.address, NON_HOLDER, PRICE, BUDGET, termsHash, deadline]],
    ['requestAdvance', [jobId, SUGGESTED, ZERO_HASH]],
  ]) {
    rev = await revertOf(NON_HOLDER, vault, vaultAbi, fn, args);
    check(rev?.name === 'AgentIdRequired' && same(rev.args[0], NON_HOLDER), `JobVault.${fn} from a non-holder reverts ${rev ? `${rev.name}(${rev.args.join(', ')})` : '(it did not revert)'}`);
  }

  r = await npmRun('check:deployment', [...checkArgs, '--stage', 'live']);
  check(r.code === 0, 'npm run check:deployment --stage live still passes after the job');

  // The indexer stays INDEX_CONFIRMATIONS (2) blocks behind the head; mine past that.
  await rpc('anvil_mine', ['0x3']);

  // 7 ── the API
  section('7. The backend API, indexing the fork');
  const apiDir = join(tmp, 'api');
  mkdirSync(apiDir, { recursive: true });
  const config = JSON.parse(readFileSync(join(ROOT, 'skills', 'floatline', 'config.json'), 'utf8'));
  Object.assign(config, { rpcUrls: [FORK], logsRpcUrls: [], jobVault: vault, deploymentBlock: Number(deploymentBlock) });
  delete config.floatPool;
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
      // A server that does not see the vault in this config will never index it.
      if (health?.contractsDeployed === false) break;
      if (health?.index?.indexedThrough >= Number(settleBlock)) break;
    } catch {}
  }
  if (health?.contractsDeployed === false) {
    throw new Abort(
      `src/server.mjs answers contractsDeployed: false for a config with jobVault ${vault} and no floatPool: this backend/src does not read the single-contract config yet, so the API checks cannot run`,
    );
  }
  if (!(health?.index?.indexedThrough >= Number(settleBlock))) {
    console.log(indent(redact(apiLog.text)));
    throw new Abort(`the API did not index through block ${settleBlock} within 120 s (${health ? JSON.stringify(health.index) : 'no answer'})`);
  }
  check(health.chainId === BSC_CHAIN_ID && health.contractsDeployed, `src/server.mjs on ${API} indexed the fork through block ${health.index.indexedThrough}`);

  const gate = (await getJson('/api/gate')).body ?? {};
  const counted = (gate.holders ?? []).map((h) => getAddress(h.address));
  console.log(`  /api/gate: count ${gate.count}, contracts ${JSON.stringify(gate.contracts)}, holders ${(gate.holders ?? []).map((h) => `${h.address} (${h.agentId})`).join(', ')}`);
  check(
    gate.count === 2 && counted.length === 2 && [customer.address, operator.address].every((x) => counted.includes(x)) && !counted.includes(SAFE),
    '/api/gate counts exactly the 2 holders; the Safe sent transactions too but is not counted',
  );
  check(Array.isArray(gate.contracts) && gate.contracts.length === 1 && same(gate.contracts[0], vault), '/api/gate counts calls to one contract, JobVault');

  const jobs = (await getJson('/api/jobs')).body ?? {};
  const listed = (jobs.jobs ?? []).find((j) => j.jobId?.toLowerCase() === jobId.toLowerCase());
  check(jobs.total === 1 && listed?.status === 'Accepted', `/api/jobs lists the job as ${listed?.status ?? 'missing'}`);

  const detail = (await getJson(`/api/jobs/${jobId}`)).body ?? {};
  const neg = detail.negotiation ?? {};
  const txOf = (e) => String((typeof e?.tx === 'string' ? e.tx : e?.tx?.hash) ?? e?.txHash ?? e?.tx_hash ?? '').toLowerCase();
  // The thread also has system lines (delivery, settlement); the moves are the entries with an ask
  // number that a party made.
  const kindOf = (e) => String(e?.move ?? e?.kind ?? e?.type ?? '');
  const moves = (neg.thread ?? []).filter(
    (e) => e && e.askNo !== undefined && e.askNo !== null && e.role !== 'system' && e.actor !== 'system' && !/settl|deliver|write/i.test(kindOf(e)),
  );
  const sent = [askTx1, declineTx, askTx2, releaseTx].map((h) => h.toLowerCase());
  console.log(`  /api/jobs/${jobId.slice(0, 10)}..: negotiation status ${neg.status}, asks ${neg.asks}, thread ${moves.length} moves; credit change ${JSON.stringify(detail.creditChange)}`);
  check(neg.status === 'Settled' && Number(neg.asks) === 2, `/api/jobs/<id> negotiation is Settled after 2 asks (got ${neg.status}, ${neg.asks})`);
  check(
    moves.length === sent.length && moves.every((e, i) => txOf(e) === sent[i]),
    '/api/jobs/<id> thread shows every move in order: ask #1, the decline with its suggestion, ask #2, the release',
  );
  check(
    detail.creditChange?.beforeBps === Number(creditBefore.rateBps) && detail.creditChange?.afterBps === Number(creditAfter.rateBps),
    `/api/jobs/<id> shows the credit change ${creditBefore.rateBps} -> ${creditAfter.rateBps} bps`,
  );

  // Notes: the store keeps a file only when an indexed move carries its hash.
  const publish = async (bytes) => {
    const res = await fetch(`${API}/api/documents`, { method: 'POST', body: bytes, signal: AbortSignal.timeout(30_000) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  let pub = await publish(notes.decline.bytes);
  const back = await fetch(`${API}/api/documents/${notes.decline.hash}`, { signal: AbortSignal.timeout(30_000) });
  const backBytes = Buffer.from(await back.arrayBuffer());
  check(pub.status === 200 && back.status === 200 && backBytes.equals(notes.decline.bytes), "POST /api/documents keeps the decline's note, whose hash is on chain, and serves it back byte for byte");
  pub = await publish(Buffer.from(JSON.stringify({ floatlineNote: 1, jobId, move: 'ask', askNo: 3, amountUSDT: '9.99', text: 'never on chain' })));
  check(pub.status >= 400 && pub.status < 500, `POST /api/documents refuses a note no move carries (status ${pub.status})`);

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
