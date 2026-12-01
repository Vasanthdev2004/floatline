// Rehearses the launch page (scripts/launch.mjs) on a local fork of BSC, in a real browser.
//
//   npm run rehearse:launch      # needs Foundry (anvil, forge), Chrome or Edge, and npm install here
//
// 1. anvil forks BSC a few blocks behind the head (chain id stays 56). The official Safe 1.4.1
//    contracts, USDT and the Agent ID registry are the real ones, read from BSC.
// 2. The launch page server starts against the fork, with its progress, config.json and manifest
//    in a temporary folder, so the real skills/floatline/config.json, deployments/ and
//    backend/.launch/ are never touched (the run checks that).
// 3. Headless Chrome opens the page with a stand-in wallet: an EIP-6963 provider that sends each
//    transaction from anvil's first dev account. The run clicks through every step as a person
//    would: connect, create the Safe, deploy, record, the job cap, open, the verification file.
// 4. It reads the chain and the written files back, tries the refusals (a second deploy, a plain
//    wallet as the Safe, requests from another site), and ends with a PASS / FAIL table.
//
// Nothing is sent to BSC: the fork reads it through a relay that refuses any write.
//
// Environment: BSC_RPC_URL (optional upstream, never printed), CHROME (browser path),
// REHEARSE_LAUNCH_ANVIL_PORT (8572), REHEARSE_LAUNCH_PORT (8573), REHEARSE_KEEP_TEMP=1.

import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync, copyFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, http, parseAbi, getAddress, toHex, parseUnits } from 'viem';
import { BSC_CHAIN_ID, BSC_USDT, AGENT_ID_REGISTRY, MAX_JOB_PAYMENT, VAULT_READ_ABI } from './setup-plan.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const BACKEND = resolve(here, '..');
const REPO = resolve(BACKEND, '..');
const DEFAULT_RPC = 'https://bsc-rpc.publicnode.com';
const UPSTREAM = process.env.BSC_RPC_URL?.trim() || DEFAULT_RPC;
const UPSTREAM_LABEL = process.env.BSC_RPC_URL?.trim() ? '$BSC_RPC_URL' : DEFAULT_RPC;
const port = (name, fallback) => Number(process.env[name] || fallback);
const ANVIL_PORT = port('REHEARSE_LAUNCH_ANVIL_PORT', 8572);
const PAGE_PORT = port('REHEARSE_LAUNCH_PORT', 8573);
const FORK = `http://127.0.0.1:${ANVIL_PORT}`;
const PAGE = `http://127.0.0.1:${PAGE_PORT}`;
const PAGE2_PORT = PAGE_PORT + 1;
const PAGE2 = `http://127.0.0.1:${PAGE2_PORT}`;
const KEEP = process.env.REHEARSE_KEEP_TEMP === '1';
// anvil's first two dev accounts: the stand-in wallet, and the merchant wallet.
const WALLET = getAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
const MERCHANT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
// No code on BSC: a plain wallet, which the page must refuse as the Safe.
const PLAIN = getAddress('0x0000000000000000000000000000bad0bad0bad0');
const SAFE_L2 = getAddress('0x29fcB43b46531BcA003ddC8FCB67FFE91900C762');
const SAFE_ABI = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)', 'function VERSION() view returns (string)']);
const USDT_ABI = parseAbi(['function allowance(address owner, address spender) view returns (uint256)']);

const rows = [];
const children = new Set();
let failed = false;
class Abort extends Error {}
function must(ok, what, detail = '') {
  rows.push([ok ? 'PASS' : 'FAIL', what, ok ? '' : detail]);
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${ok || !detail ? '' : `\n        ${detail}`}`);
  if (!ok) failed = true;
  return ok;
}
const section = (t) => console.log(`\n${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errorText = (err) => String(err?.shortMessage ?? err?.message ?? err).split('\n')[0].slice(0, 200);
const redact = (text) => String(text).split(UPSTREAM).join('<BSC_RPC_URL>');
const hashFile = (p) => (existsSync(p) ? (statSync(p).isDirectory() ? `dir:${readdirSync(p).sort().join(',')}` : createHash('sha256').update(readFileSync(p)).digest('hex')) : 'absent');

function tool(name) {
  if (process.env[name.toUpperCase()]) return process.env[name.toUpperCase()];
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  return existsSync(local) ? local : name;
}

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const candidates = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function start(command, args, options = {}) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], ...options });
  children.add(child);
  let text = '';
  const add = (c) => {
    text += c;
    if (text.length > 50_000) text = text.slice(-50_000);
  };
  child.stdout?.on('data', add);
  child.stderr?.on('data', add);
  child.on('exit', () => children.delete(child));
  return { child, log: () => text };
}

// ── the read-only relay (as in rehearse-fork.mjs) ──────────────────────────

const HASH_LOOKUPS = new Set(['eth_getTransactionReceipt', 'eth_getTransactionByHash', 'eth_getRawTransactionByHash']);
const WRITES = /^(eth_send|eth_sign|personal_|wallet_|eth_submit)/;
async function startRelay() {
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
      const answer = (m) =>
        WRITES.test(String(m?.method ?? ''))
          ? { jsonrpc: '2.0', id: m?.id ?? null, error: { code: -32601, message: `relay: ${m?.method} is refused` } }
          : HASH_LOOKUPS.has(m?.method)
            ? { jsonrpc: '2.0', id: m.id, result: null }
            : null;
      const local = new Map(batch.map((m) => [m, answer(m)]).filter(([, a]) => a));
      const rest = batch.filter((m) => !local.has(m));
      let upstream = [];
      if (rest.length) {
        const up = await fetch(UPSTREAM, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(Array.isArray(msg) ? rest : rest[0]), signal: AbortSignal.timeout(60_000) });
        const text = await up.text();
        if (!Array.isArray(msg)) return reply(up.status, text);
        upstream = JSON.parse(text);
      }
      if (!Array.isArray(msg)) return reply(200, local.get(msg));
      const byId = new Map(upstream.map((a) => [a.id, a]));
      reply(200, batch.map((m) => local.get(m) ?? byId.get(m.id)));
    } catch (err) {
      reply(502, { jsonrpc: '2.0', id: null, error: { code: -32603, message: `relay: ${errorText(err)}` } });
    }
  });
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) };
}

// ── the browser (Chrome DevTools Protocol over the built-in WebSocket) ──────

async function openBrowser(chrome, profile) {
  const { child, log } = start(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank']);
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(100);
  if (!existsSync(portFile)) throw new Abort(`the browser did not start:\n${log()}`);
  const debugPort = readFileSync(portFile, 'utf8').split(/\r?\n/)[0];
  const target = await (await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((done, fail) => {
    ws.onopen = done;
    ws.onerror = () => fail(new Abort('could not reach the browser'));
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.id && waiting.has(msg.id)) {
      const { done, fail } = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? fail(new Error(msg.error.message)) : done(msg.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((done, fail) => {
      const n = ++id;
      waiting.set(n, { done, fail });
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  return { send, evaluate, close: () => (ws.close(), child.kill()) };
}

/// The stand-in wallet: an EIP-6963 provider whose transactions anvil signs for its dev account.
const mockWallet = (rpc, account) => `(() => {
  const RPC = ${JSON.stringify(rpc)}, ACCOUNT = ${JSON.stringify(account)};
  let id = 0;
  window.__sent = [];
  const call = async (method, params) => {
    const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
    const j = await r.json();
    if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
    return j.result;
  };
  const provider = {
    async request({ method, params = [] }) {
      if (method === 'eth_requestAccounts' || method === 'eth_accounts') return [ACCOUNT];
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
      if (method === 'eth_sendTransaction') { const hash = await call(method, params); window.__sent.push({ to: params[0].to ?? null, hash }); return hash; }
      return call(method, params);
    },
    on() {}, removeListener() {},
  };
  const info = Object.freeze({ uuid: '6c1f2b1e-0000-4000-8000-00000000f10a', name: 'Test wallet', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>', rdns: 'test.floatline' });
  const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: Object.freeze({ info, provider }) }));
  window.addEventListener('eip6963:requestProvider', announce);
  announce();
})();`;

// ── plain HTTP probes (a browser would not let a page set Host) ─────────────

function probe(path, { method = 'GET', headers = {}, body, port = PAGE_PORT } = {}) {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => done({ status: res.statusCode, text }));
    });
    req.on('error', fail);
    if (body) req.write(body);
    req.end();
  });
}
const API_HEADERS = { 'x-floatline-launch': '1', host: `127.0.0.1:${PAGE_PORT}` };
const status = async () => JSON.parse((await probe('/api/status', { headers: API_HEADERS })).text);
/// A JSON API call as the page makes it, on this page or the second one.
async function call(path, body, port = PAGE_PORT) {
  const headers = { 'x-floatline-launch': '1', host: `127.0.0.1:${port}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const r = await probe(path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body), port });
  let json = null;
  try {
    json = JSON.parse(r.text);
  } catch {}
  return { status: r.status, json, text: r.text };
}

// ── run ─────────────────────────────────────────────────────────────────────

async function main() {
  const temp = mkdtempSync(join(tmpdir(), 'floatline-launch-'));
  const realFiles = [join(REPO, 'skills', 'floatline', 'config.json'), join(REPO, 'deployments', 'bsc-mainnet.json'), join(BACKEND, '.launch'), join(REPO, 'contracts', 'broadcast')];
  const before = realFiles.map(hashFile);
  let relay, browser;
  try {
    console.log('Floatline launch page rehearsal');
    console.log(`  forks ${UPSTREAM_LABEL} (read only); anvil on ${FORK}, the page on ${PAGE}`);

    section('1. A fork of BSC');
    const chrome = findChrome();
    if (!chrome) throw new Abort('no Chrome or Edge found; set CHROME to the browser path');
    const upstream = createPublicClient({ transport: http(UPSTREAM, { timeout: 30_000, retryCount: 2 }) });
    must((await upstream.getChainId()) === BSC_CHAIN_ID, `${UPSTREAM_LABEL} is BSC mainnet`);
    const forkBlock = (await upstream.getBlockNumber()) - 5n;
    for (const [label, url] of [['the fork port', FORK], ['the page port', PAGE], ['the second page port', PAGE2]]) {
      const taken = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(2000) }).then(() => true, () => false);
      if (taken) throw new Abort(`${label} (${url}) is already in use. Stop what runs there, or set the REHEARSE_LAUNCH_* ports.`);
    }
    relay = await startRelay();
    const anvil = start(tool('anvil'), ['--fork-url', relay.url, '--fork-block-number', String(forkBlock), '--port', String(ANVIL_PORT), '--no-storage-caching']);
    const fork = createPublicClient({ transport: http(FORK, { timeout: 120_000, retryCount: 1 }) });
    for (let i = 0; ; i++) {
      try {
        await fork.getBlockNumber();
        break;
      } catch {
        if (i > 240 || anvil.child.exitCode !== null) throw new Abort(`anvil did not start:\n${redact(anvil.log())}`);
        await sleep(500);
      }
    }
    if (!must((await fork.getChainId()) === BSC_CHAIN_ID && (await fork.getBlockNumber()) === forkBlock, `the node on ${FORK} is this run's anvil fork of BSC at block ${forkBlock}, chain id 56`)) {
      throw new Abort('the node on the fork port is not the fork this run started; nothing was changed on it');
    }
    const rpc = (method, params) => fork.request({ method, params });
    // anvil's dev keys are public, and on BSC this account carries someone's EIP-7702 delegation.
    // Cleared on the fork, so the stand-in wallet is a plain account, as the real one is.
    await rpc('anvil_setCode', [WALLET, '0x']);
    await rpc('anvil_setBalance', [WALLET, toHex(parseUnits('1', 18))]);
    must((await fork.getCode({ address: WALLET })) === undefined || (await fork.getCode({ address: WALLET })) === '0x', 'the stand-in wallet is a plain account with 1 BNB for gas');

    section('2. The launch page server, writing to a temporary folder');
    const config = join(temp, 'config.json');
    copyFileSync(join(REPO, 'skills', 'floatline', 'config.json'), config);
    const out = join(temp, 'bsc-mainnet.json');
    const stateDir = join(temp, 'state');
    const server = start(process.execPath, ['scripts/launch.mjs', '--rpc', FORK, '--port', String(PAGE_PORT), '--state-dir', stateDir, '--config', config, '--out', out], { cwd: BACKEND });
    for (let i = 0; ; i++) {
      if (/open http/.test(server.log())) break;
      if (i > 600 || server.child.exitCode !== null) throw new Abort(`the page server did not start:\n${redact(server.log())}`);
      await sleep(500);
    }
    const first = await status();
    must(!first.build.error && first.build.contractsClean, 'JobVault builds from a clean contracts/ tree', first.build.error);
    must(first.safeInfra?.ok === true, 'the official Safe 1.4.1 factory, singleton and fallback handler match their published code hashes on the fork', JSON.stringify(first.safeInfra));

    section('3. Requests from anywhere but the page are refused');
    must((await probe('/api/status', { headers: { host: `127.0.0.1:${PAGE_PORT}` } })).status === 403, 'an API call without the page header gets 403');
    must((await probe('/api/status', { headers: { ...API_HEADERS, host: `evil.example:${PAGE_PORT}` } })).status === 403, 'a request with another Host (DNS rebinding) gets 403');
    must(
      (await probe('/api/wallet', { method: 'POST', headers: { ...API_HEADERS, origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ address: MERCHANT }) })).status === 403,
      'a POST from another origin gets 403',
    );
    const pageHtml = await probe('/', { headers: { host: `127.0.0.1:${PAGE_PORT}` } });
    must(pageHtml.status === 200 && pageHtml.text.includes('Floatline launch'), 'the page itself loads');

    const forkVaultLike = BSC_USDT;
    section('4. Preparations are bound to their wallet');
    await call('/api/wallet', { address: WALLET });
    const prepA = await call('/api/prepare', { step: 'safe' });
    must(prepA.status === 200 && prepA.json?.tx?.to && same(prepA.json.wallet, WALLET), 'a Safe is prepared for the wallet', prepA.text);
    await call('/api/wallet', { address: MERCHANT });
    const handOther = await call('/api/handing', { step: 'safe', rev: prepA.json.rev, account: MERCHANT });
    must(handOther.status === 409 && /prepared for/.test(handOther.text), 'after a switch to another account, that Safe creation cannot be handed to the wallet', handOther.text);
    await call('/api/wallet', { address: WALLET });
    const prepB = await call('/api/prepare', { step: 'safe' });
    must(prepB.json?.rev === prepA.json.rev && prepB.json.tx.data === prepA.json.tx.data, 'preparing the Safe again offers the same transaction (same salt, same address), so it can only be created once');
    // A mined transaction that is not the prepared one is not counted.
    const other = await fork.request({ method: 'eth_sendTransaction', params: [{ from: WALLET, to: WALLET, value: '0x0' }] });
    await call('/api/sent', { step: 'safe', hash: other });
    const afterOther = await status();
    must(!afterOther.pending && !afterOther.safe && /not the one prepared/.test(afterOther.notes?.safe ?? ''), 'a pasted hash of another transaction is not counted', JSON.stringify(afterOther.notes));
    must((await call('/api/safe/use', { address: forkVaultLike })).status === 400, 'a contract that is not an official Safe proxy is refused as the Safe');

    section('5. Clicking through the page with a stand-in wallet');
    browser = await openBrowser(chrome, join(temp, 'chrome'));
    await browser.send('Page.enable');
    // The page's CSP allows connections to itself only; the stand-in wallet talks to anvil.
    await browser.send('Page.setBypassCSP', { enabled: true });
    await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: mockWallet(FORK, WALLET) });
    await browser.send('Page.navigate', { url: `${PAGE}/` });
    const js = (expr) => browser.evaluate(expr);
    const stateOf = (step) => js(`document.querySelector('[data-step="${step}"]')?.dataset.state ?? null`);
    const pageError = () => js(`document.querySelector('#error.show')?.textContent ?? ''`);
    const click = async (selector) => {
      for (let i = 0; i < 100; i++) {
        const r = await js(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return 'missing'; if (el.disabled) return 'disabled'; el.click(); return 'ok'; })()`);
        if (r === 'ok') return;
        await sleep(200);
      }
      throw new Abort(`could not click ${selector}; page error: ${await pageError()}`);
    };
    const type = (id, value) => js(`(() => { const el = document.getElementById(${JSON.stringify(id)}); el.closest('details')?.setAttribute('open', ''); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    const waitFor = async (what, test, ms = 120_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (await test()) return true;
        const err = await pageError();
        if (err) throw new Abort(`${what}: the page shows an error: ${err}`);
        await sleep(300);
      }
      throw new Abort(`${what}: timed out`);
    };
    const stepDone = (step) => waitFor(`step ${step}`, async () => (await stateOf(step)) === 'done');

    await waitFor('the wallet button', async () => js(`!!document.querySelector('[data-action="connect"]')`), 30_000);
    await click('[data-action="connect"]');
    await stepDone('wallet');
    must(same((await status()).wallet?.address, WALLET), 'step 1: the page connects the wallet on chain 56');

    await type('safe-address', PLAIN);
    await click('[data-action="safe-use"]');
    for (let i = 0; i < 50 && !(await pageError()); i++) await sleep(200);
    must(/no code/.test(await pageError()), 'step 2: a plain wallet is refused as the Safe', await pageError());
    await js(`document.querySelector('#error').classList.remove('show')`);

    await click('[data-action="prepare"][data-step="safe"]');
    await click('[data-action="send"][data-step="safe"]');
    await stepDone('safe');
    const afterSafe = await status();
    const safe = afterSafe.safe.address;
    const read = (address, abi, functionName, args = []) => fork.readContract({ address, abi, functionName, args });
    const owners = await read(safe, SAFE_ABI, 'getOwners');
    must(owners.length === 1 && same(owners[0], WALLET) && (await read(safe, SAFE_ABI, 'getThreshold')) === 1n, `step 2: a new Safe ${safe}, owned by the wallet alone`);
    must((await read(safe, SAFE_ABI, 'VERSION')) === '1.4.1' && same(`0x${(await fork.getStorageAt({ address: safe, slot: '0x0' })).slice(-40)}`, SAFE_L2), 'step 2: the Safe is a proxy of the official SafeL2 1.4.1');

    const lost = await call('/api/prepare', { step: 'deploy' });
    await call('/api/handing', { step: 'deploy', rev: lost.json.rev, account: WALLET });
    const blocked = await call('/api/prepare', { step: 'deploy' });
    must(blocked.status === 409 && blocked.json?.code === 'maybe-pending', 'a deploy handed to the wallet without an answer blocks a new one until the owner says nothing is pending', blocked.text);
    await click('[data-action="prepare"][data-step="deploy"]');
    await waitFor('the "nothing pending" choice', async () => js(`!!document.querySelector('[data-action="prepare-anyway"][data-step="deploy"]')`), 30_000);
    await click('[data-action="prepare-anyway"][data-step="deploy"]');
    await click('[data-action="send"][data-step="deploy"]');
    await stepDone('deploy');
    await waitFor('checks after the deploy', async () => (await status()).results.deployed);
    const afterDeploy = await status();
    const vault = afterDeploy.vault.address;
    must(afterDeploy.results.deployed.ok, `step 3: JobVault ${vault} deployed; check:deployment --stage deployed all PASS`, afterDeploy.results.deployed.output);

    await type('merchant', MERCHANT);
    await click('[data-action="record"]');
    await stepDone('record');
    must((await status()).results.record.ok, 'step 4: the deployment is recorded (apply-deployment --tx)');

    await click('[data-action="prepare"][data-step="cap"]');
    await click('[data-action="send"][data-step="cap"]');
    await stepDone('cap');
    await waitFor('checks after the cap', async () => (await status()).results.capped);
    must((await status()).results.capped.ok, 'step 5: the Safe set the 5 USDT job cap; check:deployment --stage capped all PASS', (await status()).results.capped.output);

    await click('[data-action="prepare"][data-step="open"]');
    await click('[data-action="send"][data-step="open"]');
    await stepDone('open');
    await waitFor('checks after opening', async () => (await status()).results.live);
    must((await status()).results.live.ok, 'step 6: the Safe opened JobVault; check:deployment --stage live all PASS', (await status()).results.live.output);

    await click('[data-action="verify-file"]');
    await waitFor('the verification file', async () => (await status()).results.verifyFile?.ok, 300_000);
    must(existsSync(join(stateDir, 'JobVault.standard-input.json')), 'step 7: the BscScan verification file is written');
    const sent = await js('window.__sent');
    must(sent.length === 4, `the wallet was asked for exactly 4 transactions (Safe, deploy, cap, open): ${sent.length}`);

    section('6. The chain and the written files');
    const v = (fn, args = []) => read(vault, VAULT_READ_ABI, fn, args);
    must(same(await v('admin'), safe) && same(await v('pendingAdmin'), '0x0000000000000000000000000000000000000000'), 'JobVault.admin() is the Safe, no handoff under way');
    must(same(await v('asset'), BSC_USDT) && same(await v('registry'), AGENT_ID_REGISTRY), 'JobVault uses BSC USDT and the Agent ID registry');
    must((await v('maxJobPayment')) === MAX_JOB_PAYMENT && (await v('paused')) === false, 'JobVault is open with the 5 USDT job cap');
    must((await read(BSC_USDT, USDT_ABI, 'allowance', [safe, vault])) === 0n, 'the Safe approved nothing');
    const cfg = JSON.parse(readFileSync(config, 'utf8'));
    must(same(cfg.jobVault, vault) && cfg.deploymentBlock === afterDeploy.vault.block, 'config.json (scratch copy) has the JobVault and its deploy block');
    must(same(cfg.merchant.address, MERCHANT) && cfg.website === 'https://floatline-sooty.vercel.app', 'config.json has the merchant wallet and the website');
    const manifest = JSON.parse(readFileSync(out, 'utf8'));
    must(
      manifest.chainId === 56 && same(manifest.contracts.JobVault.address, vault) && same(manifest.safe, safe) && same(manifest.deployer, WALLET),
      'the manifest records chain 56, JobVault, the Safe and the deployer',
    );
    must(manifest.contracts.JobVault.creationCodeMatchesBuild === true, 'the manifest: the deployed creation code matches the build byte for byte');

    section('7. What the page refuses');
    const again = await probe('/api/prepare', { method: 'POST', headers: { ...API_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ step: 'deploy' }) });
    must(again.status === 409 && /never deploys a second/.test(again.text), 'a second deploy is refused (stop rule 1)', again.text);
    const newSafe = await probe('/api/prepare', { method: 'POST', headers: { ...API_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ step: 'safe' }) });
    must(newSafe.status === 409, 'a new Safe after the deploy is refused');
    const capAfter = await call('/api/prepare', { step: 'cap' });
    must(capAfter.status === 409 && /launch is complete/.test(capAfter.text), 'after the launch, the page prepares no further Safe transaction', capAfter.text);
    const second = start(process.execPath, ['scripts/launch.mjs', '--rpc', FORK, '--port', String(PAGE2_PORT), '--state-dir', join(temp, 'state2'), '--config', config, '--out', out, '--no-build'], { cwd: BACKEND });
    for (let i = 0; ; i++) {
      if (/open http/.test(second.log())) break;
      if (i > 240 || second.child.exitCode !== null) throw new Abort(`the second page server did not start:\n${redact(second.log())}`);
      await sleep(500);
    }
    await call('/api/wallet', { address: WALLET }, PAGE2_PORT);
    const useSafe = await call('/api/safe/use', { address: safe }, PAGE2_PORT);
    must(useSafe.status === 200, 'a fresh page accepts the existing official Safe', useSafe.text);
    const deploy2 = await call('/api/prepare', { step: 'deploy' }, PAGE2_PORT);
    must(deploy2.status === 409 && /already records JobVault/.test(deploy2.text), 'a fresh page with no progress of its own refuses to deploy over the recorded JobVault', deploy2.text);
    const badHash = await probe('/api/sent', { method: 'POST', headers: { ...API_HEADERS, 'content-type': 'application/json' }, body: JSON.stringify({ step: 'cap', hash: sent[0].hash }) });
    must(badHash.status === 409, 'a transaction hash for a step with nothing prepared is refused');
  } catch (err) {
    must(false, 'the rehearsal ran to the end', err instanceof Abort ? err.message : errorText(err));
  } finally {
    browser?.close();
    for (const c of children) c.kill();
    relay?.close();
    await sleep(500);
    const after = realFiles.map(hashFile);
    section('8. The real files');
    must(
      before.every((h, i) => h === after[i]),
      'skills/floatline/config.json, deployments/, backend/.launch/ and contracts/broadcast/ are untouched',
      realFiles.filter((_, i) => before[i] !== after[i]).join(', '),
    );
    if (KEEP) console.log(`\n  kept ${temp}`);
    else rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  const pass = rows.filter((r) => r[0] === 'PASS').length;
  console.log(`\n${pass} of ${rows.length} checks PASS.`);
  console.log(failed ? 'Rehearsal FAIL.' : 'Rehearsal PASS.');
  process.exit(failed ? 1 : 0);
}

const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
main();
