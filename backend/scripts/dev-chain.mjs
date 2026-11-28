// Local demo: starts a local chain, deploys the contracts, runs jobs into every state and
// serves the API and the merchant on top of it. For building and checking the website.
//
//   node scripts/dev-chain.mjs          # API on http://localhost:8787, chain on :8545
//
// Nothing here touches a real network or real money. Needs `forge build` in ../contracts and
// anvil on PATH (or ANVIL=/path/to/anvil). Stop with Ctrl+C.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createPublicClient, createWalletClient, http, parseUnits, getAddress, keccak256, toHex } from 'viem';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/server.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', '..', 'contracts', 'out');
const ANVIL_PORT = Number(process.env.ANVIL_PORT || 8545);
const API_PORT = Number(process.env.PORT || 8787);
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const CHAIN = { id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const u = (s) => parseUnits(s, 18);

function findAnvil() {
  if (process.env.ANVIL) return process.env.ANVIL;
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? 'anvil.exe' : 'anvil');
  return existsSync(local) ? local : 'anvil';
}
function artifact(name) {
  const path = join(OUT, `${name}.sol`, `${name}.json`);
  if (!existsSync(path)) throw new Error(`missing ${path}; run "forge build" in contracts/ first`);
  const a = JSON.parse(readFileSync(path, 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode.object };
}

const pub = createPublicClient({ chain: CHAIN, transport: http(RPC) });
const wallet = createWalletClient({ chain: CHAIN, transport: http(RPC) });

async function waitForRpc() {
  for (let i = 0; i < 100; i++) {
    try {
      await pub.getBlockNumber();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('anvil did not start');
}
async function mined(hash) {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') throw new Error(`tx ${hash} reverted`);
  return r;
}
async function deploy(name, args, from) {
  const { abi, bytecode } = artifact(name);
  const r = await mined(await wallet.deployContract({ abi, bytecode, args, account: from }));
  return { address: getAddress(r.contractAddress), abi };
}
const write = async (c, functionName, args, from) => mined(await wallet.writeContract({ address: c.address, abi: c.abi, functionName, args, account: from }));
const rpc = (method, params = []) => pub.request({ method, params });
const skip = async (seconds) => {
  await rpc('evm_increaseTime', [seconds]);
  await rpc('evm_mine');
};

async function main() {
  // Start the chain in the past, so that after the demo moves the clock forward (a review period,
  // and some time between jobs) every job is dated before now, the newest about an hour ago.
  const genesis = Math.floor(Date.now() / 1000) - (3 * 86400 + 10 * 3600);
  const anvil = spawn(findAnvil(), ['--port', String(ANVIL_PORT), '--silent', '--timestamp', String(genesis)], { stdio: 'ignore' });
  const stop = () => {
    anvil.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  await waitForRpc();
  const accounts = (await wallet.getAddresses()).map((a) => getAddress(a));
  const [admin, opA, opB, opC, opD, custA, custB, custC, merchant, stranger] = accounts;

  const usdt = await deploy('MockUSDT', [], admin);
  const registry = await deploy('MockRegistry', [], admin);
  const vault = await deploy('JobVault', [usdt.address, registry.address, admin], admin);
  const pool = await deploy('FloatPool', [usdt.address, registry.address, admin], admin);
  const deploymentBlock = Number(await pub.getBlockNumber());

  const handles = { [opA]: 'tidewright', [opB]: 'ledgerfox', [opC]: 'quillbyte', [opD]: 'northpier', [custA]: 'harborlane', [custB]: 'maplequay', [custC]: 'saltmarsh' };
  for (const [addr, handle] of Object.entries(handles)) await write(registry, 'setHandle', [addr, handle], admin);

  await write(vault, 'wireFloatPool', [pool.address], admin);
  await write(pool, 'wireJobVault', [vault.address], admin);
  await write(pool, 'setCaps', [u('100'), u('2')], admin);
  await write(vault, 'setMaxJobPayment', [u('5')], admin);
  for (const c of [custA, custB]) await write(pool, 'grantAdvanceEligibleCustomer', [c], admin); // custC is not eligible
  await write(pool, 'setPaused', [false], admin);
  await write(usdt, 'mint', [admin, u('80')], admin);
  await write(usdt, 'approve', [pool.address, u('80')], admin);
  await write(pool, 'deposit', [u('80'), admin], admin);
  await write(vault, 'setPaused', [false], admin);
  for (const c of [custA, custB, custC]) await write(usdt, 'mint', [c, u('60')], admin);

  let n = 0;
  const hash = (label) => keccak256(toHex(`${label}-${n}`));
  const now = async () => Number((await pub.getBlock()).timestamp);

  /// Run one job up to a stage: created, funded, advanced, started, delivered, accepted,
  /// finalized, refunded, disputed, disputed-refund, cancelled.
  async function job({ op, cust, price, budget = price, advance = true, expense = null, end }) {
    await skip(1500 + ((n * 977) % 1500)); // jobs arrive some minutes apart
    const salt = toHex(++n, { size: 32 });
    const id = await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [op, salt] });
    const deadline = BigInt((await now()) + 2 * 86400);
    await write(vault, 'createJob', [salt, cust, op, u(price), u(budget), hash('terms'), deadline], op);
    if (end === 'created') return id;
    if (end === 'cancelled') return write(vault, 'cancel', [id], op).then(() => id);
    await write(usdt, 'approve', [vault.address, u(price)], cust);
    await write(vault, 'fund', [id], cust);
    if (end === 'funded') return id;
    if (advance) await write(pool, 'requestAdvance', [id], op);
    if (end === 'advanced') return id;
    if (end === 'refunded-early') return write(vault, 'refund', [id], op).then(() => id);
    await write(vault, 'startWork', [id], op);
    if (expense) {
      const pay = await write(usdt, 'transfer', [merchant, u(expense)], op);
      await write(vault, 'recordExpense', [id, u(expense), keccak256(toHex(`${pay.transactionHash}-receipt`))], op);
    }
    if (end === 'started') return id;
    await write(vault, 'submitDelivery', [id, hash('delivery')], op);
    if (end === 'delivered') return id;
    if (end === 'accepted') await write(vault, 'acceptDelivery', [id], cust);
    if (end === 'finalized') {
      await skip(3 * 86400 + 60);
      await write(vault, 'finalizeDelivery', [id], op);
    }
    if (end === 'refunded') await write(vault, 'refund', [id], op);
    if (end === 'disputed' || end === 'disputed-refund' || end === 'disputed-settle') {
      await write(vault, 'dispute', [id], cust);
      if (end === 'disputed-refund') await write(vault, 'resolveDispute', [id, true], admin);
      if (end === 'disputed-settle') await write(vault, 'resolveDispute', [id, false], admin);
    }
    return id;
  }

  // History first (some of it needs the clock moved forward), then the live jobs.
  await job({ op: opA, cust: custA, price: '3', expense: '0.25', end: 'accepted' }); // tidewright: +5 points
  await job({ op: opA, cust: custB, price: '3', expense: '0.2', end: 'accepted' }); // tidewright: +5 again (new customer)
  await job({ op: opB, cust: custA, price: '4', budget: '1.5', expense: '0.15', end: 'accepted' });
  await job({ op: opC, cust: custA, price: '3', end: 'refunded' }); // quillbyte: written off, −15 points
  await job({ op: opB, cust: custB, price: '2.5', end: 'finalized' }); // settled without acceptance: no credit
  await job({ op: opD, cust: custC, price: '3', advance: false, end: 'accepted' }); // no advance: customer not eligible
  await job({ op: opC, cust: custB, price: '3', budget: '1', end: 'disputed-refund' });
  await job({ op: opA, cust: custA, price: '5', expense: '0.25', end: 'accepted' }); // same pair again: no new credit
  await job({ op: opD, cust: custA, price: '3', end: 'cancelled' });
  // Live right now.
  await job({ op: opA, cust: custB, price: '4', expense: '0.1', end: 'delivered' });
  await job({ op: opB, cust: custA, price: '3', end: 'disputed' });
  await job({ op: opD, cust: custB, price: '3', expense: '0.2', end: 'started' });
  await job({ op: opB, cust: custB, price: '3.5', end: 'advanced' });
  await job({ op: opD, cust: custA, price: '2', advance: false, end: 'funded' });
  await job({ op: opC, cust: custC, price: '2.5', end: 'created' });
  // A wallet with no Agent ID tries and fails; it must not appear anywhere.
  await write(vault, 'createJob', [toHex(999, { size: 32 }), custA, stranger, u('3'), u('3'), hash('terms'), BigInt((await now()) + 86400)], stranger).catch(() => {});
  await rpc('anvil_mine', ['0x5']);

  const dir = mkdtempSync(join(tmpdir(), 'floatline-dev-'));
  const configPath = join(dir, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      chainId: 31337,
      rpcUrls: [RPC],
      explorer: '', // a local chain has no block explorer, so the API gives no explorer links
      jobVault: vault.address,
      floatPool: pool.address,
      usdt: usdt.address,
      registry: registry.address,
      deploymentBlock,
      logChunkSize: 5000,
      merchant: { address: merchant, baseUrl: `http://localhost:${API_PORT}` },
    }),
  );
  const cfg = loadConfig({
    configPath,
    dbPath: join(dir, 'dev.sqlite'),
    port: API_PORT,
    indexConfirmations: 0n,
    cacheMs: 2000,
    syncIntervalMs: 3000,
    windowStart: 0,
    windowEnd: 99_999_999_999,
  });
  const { app, indexer } = createApp(cfg);
  await indexer.sync();
  setInterval(() => indexer.sync().catch(() => {}), 3000);
  serve({ fetch: app.fetch, port: API_PORT });

  console.log(`\nFloatline local demo is running. Nothing here is on a real network.\n`);
  console.log(`  API        http://localhost:${API_PORT}   (try /api/stats, /api/jobs, /api/pool, /api/gate, /catalog)`);
  console.log(`  chain      ${RPC} (chain 31337)`);
  console.log(`  JobVault   ${vault.address}`);
  console.log(`  FloatPool  ${pool.address}`);
  console.log(`  operators  ${opA} (tidewright.ai), ${opB} (ledgerfox.ai), ${opC} (quillbyte.ai), ${opD} (northpier.ai)`);
  console.log(`  customers  ${custA} (harborlane.ai), ${custB} (maplequay.ai), ${custC} (saltmarsh.ai, not advance-eligible)`);
  console.log(`  no Agent ID ${stranger}`);
  console.log(`\n  15 jobs: 6 settled, 2 refunded, 1 cancelled, and 6 live across every open state.\n  Ctrl+C to stop.`);
}

main().catch((e) => {
  console.error(e.shortMessage ?? e);
  process.exit(1);
});
