// End-to-end test of the backend against a local anvil chain running the real contract.
//
// One contract, JobVault. It negotiates an early release with hash-checked notes (ask, decline
// with a suggestion, re-ask, release, settle with credit), runs a replaced ask and a cash
// counter into a walk-away write-off, a plain decline with an ask that lapses at delivery, an
// ask that lapses at the deadline, a posted job another holder claims, and a call that reaches
// JobVault through another contract. It checks the merchant's payment rules and every API route
// against what actually happened on chain: the thread, both records, what can be released now,
// the display statuses, the stats, the rules, and the holder gate's counting rules. It also
// checks that the merchant's receipt hash equals the one the skill's helper CLI computes.
// Then: claimable is false while paused or above the job cap; a wallet contract releases on two
// jobs and settles both in single transactions, and each job's receipt and rate change are its
// own; delivered jobs show their exits, not walk-away numbers. Round 2 of the contract: the
// operator withdraws its own ask and asks again, a claim left idle is refunded by the customer
// (also through a wallet contract) and counts as a dropped claim, every refund carries its
// reason, and neither a withdrawal nor a refund qualifies a sender for the gate. No idle-claim
// countdown runs past the deadline (an empty block at the deadline included), neither an index
// that lags JobVault nor a cached live read that lags the index offers an idle-claim refund that
// JobVault would refuse, nothing time-based is shown as possible now when the chain's time cannot
// be read (and this machine's clock never closes the idle-claim answer), an operator's refund
// routed through the customer's wallet is not an idle claim, and a Safe that is the customer is
// not offered a ruling. Last, the index
// stops at a finalized block when asked to, and drops blocks that a reorg removed, including a
// withdrawal; and publish matches a file whose transaction was mined while a sync was running.
//
// Needs `forge build` in ../contracts, `npm install` in ../skills/floatline, and anvil and
// forge (foundry).
//   node test/e2e.mjs

import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { createPublicClient, createWalletClient, http, parseUnits, getAddress, keccak256, toBytes, toHex, concat, encodeFunctionData } from 'viem';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/server.mjs';
import { createApi } from '../src/api.mjs';
import { VAULT_ABI } from '../src/abi.mjs';
import { noteFile, MAX_NOTE_BYTES, createDocuments } from '../src/documents.mjs';
import { openDb } from '../src/db.mjs';
import { createIndexer, REORG_WINDOW } from '../src/indexer.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', '..', 'contracts', 'out');
const SKILL_CLI = resolve(here, '..', '..', 'skills', 'floatline', 'scripts', 'floatline.mjs');
const ANVIL_PORT = 8560;
const API_PORT = 8561;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const BASE = `http://127.0.0.1:${API_PORT}`;
const CHAIN = { id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const ZERO_HASH = `0x${'0'.repeat(64)}`;
const u = (s) => parseUnits(s, 18);
const execFileAsync = promisify(execFile);

// A forwarder: calldata is the target address (20 bytes) followed by the call to make. It calls
// the target with the rest and bubbles up a revert. Used to reach JobVault through a contract.
//   init:    PUSH1 0x2a PUSH1 0x0c PUSH1 0 CODECOPY PUSH1 0x2a PUSH1 0 RETURN
//   runtime: copy calldata[20:] to memory 0; CALL(gas, calldata[0:20], 0, 0, len, 0, 0);
//            on failure RETURNDATACOPY and REVERT, else STOP
const FORWARDER_BYTECODE = '0x602a600c600039602a6000f3601436038060146000376000600082600060006000356060' + '1c5af16028573d600060003e3d6000fd5b00';

/// Run the skill CLI without blocking this process: the CLI calls the server that lives here.
async function skillCli(configPath, args) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [SKILL_CLI, ...args], { env: { ...process.env, FLOATLINE_CONFIG: configPath } });
    return JSON.parse(stdout);
  } catch (e) {
    return JSON.parse(e.stdout);
  }
}

function findFoundryTool(name) {
  if (process.env[name.toUpperCase()]) return process.env[name.toUpperCase()];
  const local = join(homedir(), '.foundry', 'bin', process.platform === 'win32' ? `${name}.exe` : name);
  return existsSync(local) ? local : name;
}
const findAnvil = () => findFoundryTool('anvil');

// A wallet contract that makes several calls in one transaction, as a Safe batch or a smart
// wallet does. Test only: anyone may call it. contracts/ has no such contract, so it is compiled
// here with forge, in a scratch project.
const BATCH_WALLET_SOURCE = `// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

contract BatchWallet {
    function exec(address[] calldata to, bytes[] calldata data) external {
        for (uint256 i = 0; i < to.length; i++) {
            (bool ok, bytes memory ret) = to[i].call(data[i]);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}
`;
function compileBatchWallet(dir) {
  const root = join(dir, 'batch-wallet');
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'BatchWallet.sol'), BATCH_WALLET_SOURCE);
  writeFileSync(join(root, 'foundry.toml'), '[profile.default]\nsrc = "src"\nout = "out"\nlibs = []\nsolc_version = "0.8.26"\n');
  execFileSync(findFoundryTool('forge'), ['build', '--root', root, '--offline'], { stdio: 'pipe' });
  const a = JSON.parse(readFileSync(join(root, 'out', 'BatchWallet.sol', 'BatchWallet.json'), 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode.object };
}

function artifact(name) {
  const path = join(OUT, `${name}.sol`, `${name}.json`);
  if (!existsSync(path)) throw new Error(`missing ${path}; run "forge build" in contracts/ first`);
  const a = JSON.parse(readFileSync(path, 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode.object };
}

// cacheTime 0: viem otherwise answers getBlockNumber from a cache for up to 4 seconds. The checks
// below compare the head with the index and with the finalized block right after mining, and on
// a fast machine a cached head is already behind the chain.
const pub = createPublicClient({ chain: CHAIN, transport: http(RPC), cacheTime: 0 });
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
  assert.equal(r.status, 'success', `tx ${hash} reverted`);
  return r;
}
async function deploy(name, args, from) {
  const { abi, bytecode } = artifact(name);
  const r = await mined(await wallet.deployContract({ abi, bytecode, args, account: from }));
  return { address: getAddress(r.contractAddress), abi };
}
const write = async (c, functionName, args, from) => mined(await wallet.writeContract({ address: c.address, abi: c.abi, functionName, args, account: from }));
/// The call run against the latest block without sending it; rejects with the decoded revert.
const simulate = (c, functionName, args, from) => pub.simulateContract({ address: c.address, abi: c.abi, functionName, args, account: from });
const rpc = (method, params = []) => pub.request({ method, params });
const mine = (n) => rpc('anvil_mine', [`0x${n.toString(16)}`]);
const chainNow = async () => Number((await pub.getBlock({ blockTag: 'latest' })).timestamp);
const skip = async (seconds) => {
  await rpc('evm_increaseTime', [seconds]);
  await rpc('evm_mine');
};

async function get(path) {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.json() };
}
async function publish(bytes) {
  const res = await fetch(`${BASE}/api/documents`, { method: 'POST', body: bytes });
  return { status: res.status, body: await res.json() };
}

/// Every view, event and error the backend decodes must exist in the compiled JobVault with the
/// same types, so a contract change cannot silently break the index.
function checkAbi(compiled) {
  const ty = (p) => (p.type.startsWith('tuple') ? `(${p.components.map(ty).join(',')})${p.type.slice(5)}` : p.type);
  const sig = (x) =>
    `${x.type} ${x.name}(${(x.inputs ?? []).map((i) => ty(i) + (i.indexed ? ' indexed' : '')).join(',')})` +
    (x.outputs ? `->(${x.outputs.map(ty).join(',')})` : '') +
    (x.stateMutability ? ` ${x.stateMutability}` : '');
  for (const item of VAULT_ABI) {
    const twin = compiled.find((x) => x.type === item.type && x.name === item.name);
    assert.ok(twin, `JobVault has no ${item.type} ${item.name}`);
    assert.equal(sig(item), sig(twin));
  }
  return VAULT_ABI.length;
}

let step = 0;
const ok = (msg) => console.log(`  ok ${++step}  ${msg}`);

async function main() {
  const anvil = spawn(findAnvil(), ['--port', String(ANVIL_PORT), '--silent'], { stdio: 'ignore' });
  let server;
  try {
    await waitForRpc();
    const [admin, operator, customer, stranger, merchant, claimer, dora, relayer, frank, grace] = (await wallet.getAddresses()).map((a) => getAddress(a));

    // ── deploy and configure: one contract, no seed ──
    const usdt = await deploy('MockUSDT', [], admin);
    const registry = await deploy('MockRegistry', [], admin);
    const vault = await deploy('JobVault', [usdt.address, registry.address, admin], admin);
    const deploymentBlock = Number(await pub.getBlockNumber());
    assert.ok(checkAbi(vault.abi) > 100);
    for (const [who, handle] of [[operator, 'alice'], [customer, 'carol'], [frank, 'frank'], [claimer, 'erin'], [dora, 'dora'], [grace, 'grace'], [relayer, 'relay'], [admin, 'safeco']]) {
      await write(registry, 'setHandle', [who, handle], admin);
    }
    await write(vault, 'setMaxJobPayment', [u('5')], admin);
    await write(vault, 'setPaused', [false], admin);
    for (const [who, amount] of [[customer, '40'], [frank, '5'], [grace, '5'], [stranger, '1']]) await write(usdt, 'mint', [who, u(amount)], admin);

    const terms = `0x${'ab'.repeat(32)}`;
    const salt = (n) => `0x${n.toString(16).padStart(64, '0')}`;
    const jobIdOf = (op, s) => pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [op, s] });
    const postedIdOf = (cust, s) => pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'derivePostedJobId', args: [cust, s] });
    const deadlineIn = async (seconds) => BigInt((await chainNow()) + seconds);
    /// The operator creates, the customer approves exactly the price and funds.
    async function fundedJob(n, op, cust, price, budget = price, deadline = null) {
      const id = await jobIdOf(op, salt(n));
      const created = await write(vault, 'createJob', [salt(n), cust, op, u(price), u(budget), terms, deadline ?? (await deadlineIn(86400))], op);
      await write(usdt, 'approve', [vault.address, u(price)], cust);
      const funded = await write(vault, 'fund', [id], cust);
      return { id, created, funded };
    }
    const ask = (id, amount, note = ZERO_HASH, from = operator) => write(vault, 'requestAdvance', [id, u(amount), note], from);
    const decline = (id, askNo, suggested, note = ZERO_HASH, from = customer) => write(vault, 'declineAdvance', [id, askNo, u(suggested), note], from);
    const release = (id, askNo, amount, note = ZERO_HASH, from = customer) => write(vault, 'releaseAdvance', [id, askNo, u(amount), note], from);

    // ── job 1: funded; the server starts ──
    const { id: job1, created: operatorFirst, funded: customerFirst } = await fundedJob(1, operator, customer, '3');

    const dir = mkdtempSync(join(tmpdir(), 'floatline-backend-e2e-'));
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ id: 'set-a', rows: [1, 2, 3] }));
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ id: 'set-b', rows: [4] }));
    writeFileSync(
      join(dir, 'catalog.json'),
      JSON.stringify([
        { id: 'set-a', title: 'Set A', description: 'three rows', priceUSDT: '0.25', file: 'a.json' },
        { id: 'set-b', title: 'Set B', description: 'one row', priceUSDT: '0.10', file: 'b.json' },
      ]),
    );
    const configPath = join(dir, 'config.json');
    const fileConfig = {
      chainId: 31337,
      rpcUrls: [RPC],
      explorer: 'https://explorer.example',
      jobVault: vault.address,
      usdt: usdt.address,
      registry: registry.address,
      deploymentBlock,
      logChunkSize: 5000,
      merchant: { address: merchant, baseUrl: BASE },
    };
    writeFileSync(configPath, JSON.stringify(fileConfig));
    const cfg = loadConfig({
      configPath,
      dbPath: join(dir, 'test.sqlite'),
      catalogPath: join(dir, 'catalog.json'),
      port: API_PORT,
      indexConfirmations: 0n,
      minConfirmations: 3,
      cacheMs: 0,
      syncIntervalMs: 0,
      windowStart: 0,
      windowEnd: 99_999_999_999,
    });
    assert.equal(cfg.contractsDeployed, true);
    const built = createApp(cfg);
    server = serve({ fetch: built.app.fetch, port: API_PORT });
    // fresh: a sync a request started may have read the head before the last transaction
    const sync = () => built.indexer.sync({ fresh: true });
    const job = async (id) => {
      await sync();
      const r = await get(`/api/jobs/${id}`);
      assert.equal(r.status, 200);
      return r.body;
    };
    /// The API as it answers when the node cannot give the latest block. It then uses this
    /// machine's clock, set here to the chain's own time unless `machineMs` is given, so only the
    /// failed read differs.
    const noChainClock = async (machineMs = null) => {
      await sync();
      const chainMs = (await chainNow()) * 1000;
      const noBlock = new Proxy(built.client, { get: (t, k) => (k === 'getBlock' ? () => Promise.reject(new Error('node down')) : t[k]) });
      return createApi({ cfg, db: built.db, client: noBlock, indexer: built.indexer, documents: built.documents, machineClock: () => machineMs ?? chainMs });
    };
    const NO_CHAIN_TIME = "The chain's time could not be read just now";
    assert.equal((await get('/api/jobs/featured')).body.job, null);

    // Nothing asked yet: the contract allows an ask up to 50% of 3.00, bound by the rate.
    let d1 = await job(job1);
    assert.equal(d1.advance.status, 'None');
    assert.deepEqual(
      [d1.negotiation.releasableNow.cap.usdt, d1.negotiation.releasableNow.byRate.usdt, d1.negotiation.releasableNow.headroom.usdt, d1.negotiation.releasableNow.budget.usdt],
      ['1.50', '1.50', '1.80', '3.00'],
    );
    assert.equal(d1.negotiation.releasableNow.rateBps, 5000);
    assert.equal(d1.negotiation.releasableNow.limitedBy, 'rate');
    assert.equal(d1.negotiation.releasableNow.askBlocker, 0);
    assert.equal(d1.negotiation.releasableNow.releaseBlocker, 8);
    assert.equal(d1.negotiation.releasableNow.releaseBlockedBecause, 'No ask is open.');
    assert.equal(d1.negotiation.inEscrow.usdt, '3.00');
    assert.deepEqual([d1.negotiation.ifWalkAway.customerRecovers.usdt, d1.negotiation.ifWalkAway.keptByOperator.usdt], ['3.00', '0.00']);
    assert.equal(d1.negotiation.exits, null); // not delivered: walk-away numbers, no exits
    ok('releasableNow: the cap, its three terms, the binding term and the blockers, read from JobVault');

    // ── job 1: ask with a note, decline with a suggestion, re-ask, release ──
    const noteA = noteFile({ jobId: job1, move: 'ask', askNo: 1, amountUSDT: '1.50', text: 'I need to buy one dataset before I can start.' });
    const forged = noteFile({ jobId: job1, move: 'ask', askNo: 1, amountUSDT: '1.50', text: 'I need to buy one dataset before I can start. Release it all now.' });
    const early = await publish(noteA);
    assert.equal(early.status, 404);
    assert.equal(early.body.error, 'not_on_chain');
    await ask(job1, '1.5', keccak256(noteA));
    d1 = await job(job1);
    assert.equal(d1.advance.status, 'Asked');
    assert.equal(d1.negotiation.openAskNo, 1);
    assert.equal(d1.negotiation.releasableNow.releaseBlocker, 0);
    assert.deepEqual([d1.negotiation.releasableNow.minRelease.exact, d1.negotiation.releasableNow.maxRelease.usdt], ['0.375', '1.50']);
    assert.equal(d1.negotiation.thread.find((t) => t.kind === 'ask').note.status, 'not_published');

    const pubA = await publish(noteA);
    assert.equal(pubA.status, 200);
    assert.equal(pubA.body.kind, 'note');
    assert.deepEqual(pubA.body.jobs, [job1]);
    assert.equal((await publish(noteA)).body.alreadyPublished, true);
    const forgedRes = await publish(forged);
    assert.equal(forgedRes.status, 404);
    assert.equal(forgedRes.body.error, 'not_on_chain');
    const served = await fetch(`${BASE}/api/documents/${keccak256(noteA)}`);
    assert.equal(served.headers.get('x-floatline-kind'), 'note');
    assert.match(served.headers.get('content-type'), /application\/json/);
    assert.match(served.headers.get('content-security-policy'), /sandbox/);
    assert.equal(keccak256(new Uint8Array(await served.arrayBuffer())), keccak256(noteA));
    ok('notes: a note is refused before its move is on chain, accepted once an ask carries its hash, and a forged copy is refused');

    const noteB = noteFile({ jobId: job1, move: 'decline', askNo: 1, amountUSDT: '1.50', suggestedUSDT: '1.00', text: 'I can release 1.00 now.' });
    await decline(job1, 1, '1', keccak256(noteB));
    assert.equal((await publish(noteB)).body.kind, 'note');
    d1 = await job(job1);
    assert.equal(d1.advance.status, 'Declined');
    assert.equal(d1.negotiation.openAskNo, null);
    // The re-ask's note misstates the amount: it is accepted (the chain carries its hash) but flagged.
    const noteC = noteFile({ jobId: job1, move: 'ask', askNo: 2, amountUSDT: '1.20', text: 'Taking your suggestion.' });
    await ask(job1, '1', keccak256(noteC));
    assert.equal((await publish(noteC)).status, 200);
    await release(job1, 2, '1');
    d1 = await job(job1);
    assert.equal(d1.advance.status, 'Released');
    assert.equal(d1.advance.released.usdt, '1.00');
    assert.equal(d1.negotiation.inEscrow.usdt, '2.00');
    assert.deepEqual([d1.negotiation.ifWalkAway.customerRecovers.usdt, d1.negotiation.ifWalkAway.keptByOperator.usdt], ['2.00', '1.00']);
    assert.deepEqual([d1.negotiation.releasableNow.askBlocker, d1.negotiation.releasableNow.releaseBlocker], [4, 4]);
    ok('display status moves None -> Asked -> Declined -> Released with the negotiation');

    // ── merchant: the operator spends part of the release on a dataset ──
    await write(vault, 'startWork', [job1], operator);
    const pay = await write(usdt, 'transfer', [merchant, u('0.25')], operator); // paid, redeemed below
    const smallPay = await write(usdt, 'transfer', [merchant, u('0.05')], operator);

    const catalog = await get('/catalog');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.payTo, merchant);
    assert.deepEqual(catalog.body.datasets.map((d) => [d.id, d.priceUSDT]), [['set-a', '0.25'], ['set-b', '0.10']]);
    ok('catalog lists datasets, prices and the pay-to address');

    const q = (tx, payer) => `?tx=${tx}&payer=${payer}`;
    const under = await get(`/dataset/set-a${q(smallPay.transactionHash, operator)}`);
    assert.equal(under.status, 402);
    assert.equal(under.body.error, 'underpaid');
    assert.equal((await get(`/dataset/set-b${q(smallPay.transactionHash, operator)}`)).body.error, 'underpaid'); // 0.05 < 0.10
    ok('a payment below the price is refused');

    // The 0.25 payment is 2 blocks deep (itself + the 0.05 transfer): not enough yet.
    const shallow = await get(`/dataset/set-a${q(pay.transactionHash, operator)}`);
    assert.equal(shallow.status, 409);
    assert.equal(shallow.body.error, 'not_enough_confirmations');
    assert.equal(shallow.body.required, 3);
    await mine(3);
    ok('a payment with too few confirmations is told to wait');

    assert.equal((await get(`/dataset/set-a${q(pay.transactionHash, stranger)}`)).body.error, 'no_payment');
    assert.equal((await get(`/dataset/nope${q(pay.transactionHash, operator)}`)).status, 404);
    assert.equal((await get('/dataset/set-a?tx=0x1234&payer=' + operator)).body.error, 'bad_tx');
    assert.equal((await get(`/dataset/set-a?tx=${pay.transactionHash}&payer=alice.ai`)).body.error, 'bad_payer');
    assert.equal((await get(`/dataset/set-a${q(`0x${'77'.repeat(32)}`, operator)}`)).body.error, 'tx_not_found');
    ok('wrong payer, unknown dataset, malformed input and unknown transaction are refused');

    const redeemed = await get(`/dataset/set-a${q(pay.transactionHash, operator)}`);
    assert.equal(redeemed.status, 200);
    assert.deepEqual(redeemed.body.dataset, { id: 'set-a', rows: [1, 2, 3] });
    assert.equal(redeemed.body.paidUSDT, '0.25');
    assert.equal(redeemed.body.repeat, false);
    const cliReceipt = JSON.parse(
      execFileSync(process.execPath, [SKILL_CLI, 'receipt', '--tx', pay.transactionHash, '--payer', operator], {
        env: { ...process.env, FLOATLINE_CONFIG: configPath },
        encoding: 'utf8',
      }),
    );
    assert.equal(redeemed.body.receiptHash, cliReceipt.receiptHash);
    ok("a confirmed payment releases the dataset; receipt hash equals the skill CLI's");

    const skill = (...args) => skillCli(configPath, args);
    const skillCatalog = await skill('merchant', 'catalog');
    assert.equal(skillCatalog.ok, true);
    assert.equal(skillCatalog.payTo, merchant);
    assert.equal(skillCatalog.datasets.length, 2);
    const savedTo = join(dir, 'bought.json');
    const skillRedeem = await skill('merchant', 'redeem', '--id', 'set-a', '--tx', pay.transactionHash, '--payer', operator, '--out', savedTo);
    assert.equal(skillRedeem.ok, true);
    assert.equal(skillRedeem.receiptHash, redeemed.body.receiptHash);
    assert.deepEqual(JSON.parse(readFileSync(savedTo, 'utf8')), { id: 'set-a', rows: [1, 2, 3] });
    const skillRefused = await skill('merchant', 'redeem', '--id', 'set-b', '--tx', pay.transactionHash, '--payer', operator);
    assert.equal(skillRefused.ok, false);
    assert.equal(skillRefused.error, 'already_redeemed');
    ok('skill CLI: merchant catalog and redeem work against the server and save the dataset');

    const again = await get(`/dataset/set-a${q(pay.transactionHash, operator)}`);
    assert.equal(again.status, 200);
    assert.equal(again.body.repeat, true);
    assert.equal(again.body.receiptHash, redeemed.body.receiptHash);
    const other = await get(`/dataset/set-b${q(pay.transactionHash, operator)}`);
    assert.equal(other.status, 409);
    assert.equal(other.body.error, 'already_redeemed');
    ok('the same payment returns the same dataset again, but cannot buy a second one');

    // ── job 1 settles: the customer accepts, the release was 1.00, the pair is new: credited ──
    await write(vault, 'recordExpense', [job1, u('0.25'), redeemed.body.receiptHash], operator);
    await write(vault, 'submitDelivery', [job1, `0x${'cd'.repeat(32)}`], operator);
    const settle1 = await write(vault, 'acceptDelivery', [job1], customer);
    d1 = await job(job1);
    assert.equal(d1.status, 'Accepted');
    assert.equal(d1.advance.status, 'Settled');
    assert.equal(d1.expensesRecorded.usdt, '0.25');
    assert.deepEqual([d1.settlement.releasedEarly.usdt, d1.settlement.operatorNet.usdt], ['1.00', '2.00']);
    assert.equal(d1.settlement.acceptedByCustomer, true);
    assert.equal(d1.settlement.credited, true);
    assert.deepEqual(d1.creditChange, { beforeBps: 5000, afterBps: 5500 });
    assert.deepEqual([d1.negotiation.releasableNow.askBlocker, d1.negotiation.releasableNow.limitedBy], [2, null]);
    assert.equal(d1.negotiation.inEscrow.usdt, '0.00');
    assert.equal(d1.negotiation.ifWalkAway, null);

    const t1 = d1.negotiation.thread;
    assert.deepEqual(
      t1.map((t) => (t.type === 'move' ? t.label : t.kind)),
      ['funded', 'Ask #1', 'Suggested 1.00', 'Accepted the suggestion', 'Released all', 'started', 'delivered', 'settled'],
    );
    const [ask1, dec1, ask2, rel2] = t1.filter((t) => t.type === 'move');
    assert.deepEqual([ask1.role, ask1.actor.address, ask1.actor.agentId, ask1.askNo, ask1.amount.usdt, ask1.cap.usdt, ask1.rateBps, ask1.outcome], ['operator', operator, 'alice.ai', 1, '1.50', '1.50', 5000, 'declined']);
    assert.deepEqual([ask1.note.status, ask1.note.text, ask1.note.canonical], ['verified', 'I need to buy one dataset before I can start.', true]);
    assert.deepEqual([dec1.role, dec1.actor.agentId, dec1.asked.usdt, dec1.suggested.usdt, dec1.cap, dec1.rateBps], ['customer', 'carol.ai', '1.50', '1.00', null, null]);
    assert.deepEqual([dec1.note.status, dec1.note.text], ['verified', 'I can release 1.00 now.']);
    assert.deepEqual([ask2.acceptsSuggestion, ask2.outcome, ask2.amount.usdt], [true, 'released', '1.00']);
    assert.deepEqual([ask2.note.status, ask2.note.mismatches], ['mismatch', ['amountUSDT']]);
    assert.deepEqual([rel2.part, rel2.amount.usdt, rel2.asked.usdt, rel2.cap.usdt, rel2.rateBps, rel2.note.status], [false, '1.00', '1.00', '1.50', 5000, 'none']);
    assert.equal(rel2.txUrl, `https://explorer.example/tx/${d1.advance.releasedTx}`);
    ok('thread: every move with its party, amounts, the cap it carried and its note checked against the event; system lines in place');

    // Two-step receipt: the release, then the settlement; what left JobVault adds up to the price.
    assert.equal(d1.receipt.kind, 'settlement');
    assert.equal(d1.receipt.tx, settle1.transactionHash);
    assert.deepEqual(
      d1.receipt.steps.map((s) => [s.kind, s.transfers.map((t) => [t.fromLabel, t.toLabel, t.amount.usdt])]),
      [['release', [['JobVault', 'Operator', '1.00']]], ['settlement', [['JobVault', 'Operator', '2.00']]]],
    );
    assert.equal(d1.receipt.addsUpToPrice, true);
    assert.deepEqual(
      d1.timeline.map((e) => e.event),
      ['JobCreated', 'JobIdentityBound', 'JobFunded', 'AdvanceRequested', 'AdvanceDeclined', 'AdvanceRequested', 'AdvanceReleased', 'WorkStarted', 'ExpenseRecorded',
        'DeliverySubmitted', 'AdvanceSettled', 'CreditRepaymentRecorded', 'JobSettled', 'SettlementRecorded'], // RateChanged is keyed by Agent ID, not job
    );
    const op1 = d1.records.operator;
    assert.deepEqual(
      [op1.rateBps, op1.limit.usdt, op1.headroom.usdt, op1.outstanding.usdt, op1.lostPrincipal.usdt, op1.creditedSettlements, op1.creditedFromCustomers, op1.settledWithRelease, op1.settledJobs, op1.writeOffs, op1.penalties],
      [5500, '2.30', '2.30', '0.00', '0.00', 1, 1, 1, 1, 0, 0],
    );
    assert.equal(op1.agentIdHash, keccak256(toBytes('alice')));
    const cu1 = d1.records.customer;
    assert.deepEqual(
      [cu1.jobsFundedOrPosted, cu1.accepted, cu1.finalized, cu1.disputed, cu1.declines, cu1.releasesGranted, cu1.releasedTotal.usdt, cu1.creditsGranted, cu1.writeOffs, cu1.lostPrincipal.usdt],
      [1, 1, 0, 0, 1, 1, '1.00', 1, 0, '0.00'],
    );
    ok("both records: the operator's Agent ID record and the customer's side, after a credited settlement");

    // ── job X (frank) holds a release while job 2 is written off; then job X settles ──
    const { id: jobX } = await fundedJob(2, operator, frank, '3');
    await ask(jobX, '1');
    await release(jobX, 1, '1', ZERO_HASH, frank);

    // ── job 2: a replaced ask, a cash counter, then the operator walks away ──
    const { id: job2 } = await fundedJob(3, operator, customer, '3');
    let d2 = await job(job2);
    // 55% of 3.00 is 1.65, but 1.00 of the 2.30 limit is out on job X: headroom binds.
    assert.deepEqual([d2.negotiation.releasableNow.cap.usdt, d2.negotiation.releasableNow.limitedBy], ['1.30', 'headroom']);
    await ask(job2, '1.3');
    await ask(job2, '1.25'); // replaces ask #1, whose number goes stale
    await assert.rejects(release(job2, 1, '1.25'));
    await release(job2, 2, '1.2'); // part of the ask, paid now
    d2 = await job(job2);
    assert.equal(d2.advance.status, 'Released');
    await write(vault, 'refund', [job2], operator);
    d2 = await job(job2);
    assert.equal(d2.advance.status, 'WrittenOff');
    assert.deepEqual([d2.refund.customerAmount.usdt, d2.refund.writtenOff.usdt, d2.refund.penalty, d2.refund.reason], ['1.80', '1.20', true, 'operator']);
    assert.deepEqual(
      d2.negotiation.thread.map((t) => (t.type === 'move' ? t.label : t.kind)),
      ['funded', 'Replaced', 'Ask #2', 'Released part', 'refunded', 'writtenOff'],
    );
    const rel22 = d2.negotiation.thread.find((t) => t.kind === 'release');
    assert.deepEqual([rel22.part, rel22.asked.usdt, rel22.amount.usdt], [true, '1.25', '1.20']);
    assert.deepEqual(
      d2.receipt.steps.map((s) => [s.kind, s.transfers.map((t) => [t.fromLabel, t.toLabel, t.amount.usdt])]),
      [['release', [['JobVault', 'Operator', '1.20']]], ['refund', [['JobVault', 'Customer', '1.80']]]],
    );
    assert.equal(d2.receipt.addsUpToPrice, true);
    assert.equal(d2.creditChange, null);
    ok('replaced ask, cash counter and walk-away: the customer gets back what is left in escrow, the release is written off');

    await write(vault, 'startWork', [jobX], operator);
    await write(vault, 'submitDelivery', [jobX, `0x${'ce'.repeat(32)}`], operator);
    await write(vault, 'acceptDelivery', [jobX], frank);
    await sync();
    const featured = (await get('/api/jobs/featured')).body.job;
    assert.equal(featured.jobId, jobX);
    assert.equal(featured.advance.rateBps, 5500); // the rate when frank released
    assert.deepEqual(featured.creditChange, { beforeBps: 4000, afterBps: 4500 }); // the penalty came in between
    ok('featured receipt: the latest credited settlement, with the rate change measured at acceptance');

    // ── job 3: a plain decline, then an ask that lapses at delivery; settles with no release ──
    const { id: job3 } = await fundedJob(4, operator, customer, '2');
    const notNote = toBytes('just some words');
    const oversized = noteFile({ jobId: job3, move: 'ask', askNo: 2, amountUSDT: '0.40', text: 'x'.repeat(MAX_NOTE_BYTES) });
    assert.ok(oversized.length > MAX_NOTE_BYTES);
    await ask(job3, '0.5', keccak256(notNote));
    await decline(job3, 1, '0');
    let d3 = await job(job3);
    assert.equal(d3.advance.status, 'Declined');
    assert.equal(d3.negotiation.thread.find((t) => t.kind === 'decline').label, 'Declined');
    await ask(job3, '0.4', keccak256(oversized));
    const big = await publish(oversized);
    assert.equal(big.status, 413);
    assert.equal(big.body.error, 'too_large');
    const junkNote = await publish(notNote);
    assert.equal(junkNote.status, 422);
    assert.equal(junkNote.body.error, 'not_a_note');
    assert.equal((await fetch(`${BASE}/api/documents/${keccak256(oversized)}`)).status, 404);
    ok('notes: an anchored note over 4096 bytes and an anchored file that is not a note are both refused');

    await write(vault, 'startWork', [job3], operator);
    await write(vault, 'submitDelivery', [job3, `0x${'cf'.repeat(32)}`], operator);
    d3 = await job(job3);
    assert.equal(d3.advance.status, 'Lapsed'); // delivery closed the asking window
    assert.deepEqual(d3.negotiation.thread.filter((t) => t.kind === 'ask').map((t) => t.outcome), ['declined', 'lapsed']);
    // Delivered: no walk-away numbers; the exits instead.
    assert.equal(d3.negotiation.ifWalkAway, null);
    assert.deepEqual([d3.negotiation.exits.reviewOpen, d3.negotiation.exits.disputed, d3.negotiation.exits.inEscrow.usdt], [true, false, '2.00']);
    await write(vault, 'acceptDelivery', [job3], customer);
    d3 = await job(job3);
    assert.equal(d3.advance.status, 'NoRelease');
    assert.deepEqual([d3.settlement.releasedEarly.usdt, d3.settlement.credited], ['0.00', false]);
    ok('display status: Declined, then Lapsed when delivery closes an open ask, then NoRelease');

    // ── job 4: an ask lapses at the deadline; a decline still works after it ──
    const { id: job4 } = await fundedJob(5, operator, customer, '2', '2', await deadlineIn(3600 + 60));
    await ask(job4, '0.3');
    assert.equal((await job(job4)).advance.status, 'Asked');
    await skip(3700);
    let d4 = await job(job4);
    assert.equal(d4.advance.status, 'Lapsed');
    assert.deepEqual([d4.negotiation.releasableNow.askBlocker, d4.negotiation.releasableNow.releaseBlocker], [3, 3]);
    assert.equal(d4.negotiation.thread.find((t) => t.kind === 'ask').label, 'Lapsed');
    assert.deepEqual((await get('/api/jobs?advance=lapsed')).body.jobs.map((j) => j.jobId), [job4]);
    await assert.rejects(release(job4, 1, '0.3'));
    await decline(job4, 1, '0');
    assert.equal((await job(job4)).advance.status, 'Declined');
    await write(vault, 'refund', [job4], customer); // undelivered after the deadline: the customer takes the escrow back
    d4 = await job(job4);
    assert.equal(d4.advance.status, 'NoRelease');
    assert.deepEqual([d4.refund.customerAmount.usdt, d4.refund.writtenOff.usdt, d4.refund.reason], ['2.00', '0.00', 'timeout']);
    assert.equal(d4.negotiation.thread.find((t) => t.kind === 'refunded').reason, 'timeout');
    ok('display status: Lapsed at the deadline (release refused), a decline still works, then NoRelease');

    // ── posted jobs: the customer posts and escrows in one step, another holder claims ──
    const claimed = await postedIdOf(customer, salt(20));
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(20), u('3'), u('1'), terms, await deadlineIn(86400)], customer);
    const withdrawn = await postedIdOf(customer, salt(21));
    await write(usdt, 'approve', [vault.address, u('2')], customer);
    await write(vault, 'postJob', [salt(21), u('2'), u('2'), terms, await deadlineIn(86400)], customer);
    await sync();
    const queue = (await get('/api/jobs?status=posted')).body;
    assert.equal(queue.total, 2);
    const waiting = queue.jobs.find((j) => j.jobId === claimed);
    assert.deepEqual([waiting.status, waiting.posted, waiting.operator, waiting.customer.agentId, waiting.claimable], ['Posted', true, null, 'carol.ai', true]);
    assert.deepEqual([waiting.price.usdt, waiting.budget.usdt, waiting.advance.status], ['3.00', '1.00', 'None']);
    assert.equal((await get('/api/jobs?status=open')).body.total, 2); // live work includes posted jobs
    assert.deepEqual([(await job(claimed)).negotiation.releasableNow.askBlocker, (await job(claimed)).negotiation.ifWalkAway], [2, null]);

    // claimJob also reverts while JobVault is paused, and on a price above the current job cap
    // (the Safe can lower it after a job is posted). The board says so before anyone tries.
    const claimFlags = async () =>
      Object.fromEntries((await get('/api/jobs?status=posted')).body.jobs.map((j) => [j.jobId, [j.claimable, j.claimBlockedBecause]]));
    await write(vault, 'setMaxJobPayment', [u('2')], admin);
    let flags = await claimFlags();
    assert.deepEqual(flags[claimed], [false, 'The price is above the current job cap of 2.00 USDT, so claimJob would revert.']);
    assert.deepEqual(flags[withdrawn], [true, null]); // 2.00 is within the cap
    await assert.rejects(simulate(vault, 'claimJob', [claimed, terms], claimer), /JobTooLarge/);
    await write(vault, 'setMaxJobPayment', [u('5')], admin);
    await write(vault, 'setPaused', [true], admin);
    flags = await claimFlags();
    for (const id of [claimed, withdrawn]) assert.deepEqual(flags[id], [false, 'JobVault is paused, so no job can be claimed.']);
    await assert.rejects(simulate(vault, 'claimJob', [withdrawn, terms], claimer), /EnforcedPause/);
    await write(vault, 'setPaused', [false], admin);
    flags = await claimFlags();
    for (const id of [claimed, withdrawn]) assert.deepEqual(flags[id], [true, null]);
    // The job detail names the time it decided by: the latest block's. When the node cannot give
    // it, nothing is shown as claimable, since the deadline check needs the chain's time.
    const clocked = await job(claimed);
    assert.deepEqual([clocked.clock, clocked.claimable], [{ now: await chainNow(), fromChain: true }, true]);
    const unclocked = await noChainClock();
    const dark = await unclocked.jobDetail(claimed);
    assert.deepEqual([dark.clock, dark.claimable], [{ now: await chainNow(), fromChain: false }, false]);
    assert.equal(dark.claimBlockedBecause, `${NO_CHAIN_TIME}, so whether the deadline has passed is unknown.`);
    const darkBoard = (await unclocked.listJobs({ status: 'posted' })).jobs;
    assert.deepEqual(Object.fromEntries(darkBoard.map((j) => [j.jobId, j.claimable])), { [claimed]: false, [withdrawn]: false });
    ok('posted jobs: claimable is false while JobVault is paused, when the price is above the current job cap, and when the chain time is unread');

    const claimTx = await write(vault, 'claimJob', [claimed, terms], claimer);
    let dp = await job(claimed);
    // erin is new: 50% of 3.00 is 1.50, but the 1.00 budget binds.
    assert.deepEqual([dp.negotiation.releasableNow.cap.usdt, dp.negotiation.releasableNow.limitedBy], ['1.00', 'budget']);
    await ask(claimed, '1', ZERO_HASH, claimer);
    await release(claimed, 1, '1');
    await write(vault, 'startWork', [claimed], claimer);
    await write(vault, 'submitDelivery', [claimed, terms], claimer);
    await write(vault, 'acceptDelivery', [claimed], customer);
    await write(vault, 'cancelPosted', [withdrawn], customer);
    dp = await job(claimed);
    assert.deepEqual([dp.status, dp.posted, dp.operator.agentId, dp.claimedTx, dp.advance.status], ['Accepted', true, 'erin.ai', claimTx.transactionHash, 'Settled']);
    assert.deepEqual(dp.timeline.map((e) => e.event).slice(0, 5), ['JobPosted', 'JobClaimed', 'JobIdentityBound', 'JobFunded', 'AdvanceRequested']);
    assert.deepEqual(
      dp.receipt.steps.map((s) => [s.kind, s.transfers.map((t) => [t.fromLabel, t.toLabel, t.amount.usdt])]),
      [['release', [['JobVault', 'Operator', '1.00']]], ['settlement', [['JobVault', 'Operator', '2.00']]]],
    );
    assert.deepEqual(dp.creditChange, { beforeBps: 5000, afterBps: 5500 });
    assert.equal(dp.records.customer.creditsGranted, 2);
    const dw = await job(withdrawn);
    assert.deepEqual([dw.status, dw.operator, dw.advance.status], ['Cancelled', null, 'None']);
    assert.equal((await get('/api/jobs?status=posted')).body.total, 0);
    ok('posted jobs: queue, claim by another holder, release within the budget, credit moves, withdrawal');

    // ── field reports: the brief and the delivered work, published by the hash on chain ──
    const apiConfig = join(dir, 'config-api.json');
    writeFileSync(apiConfig, JSON.stringify({ ...fileConfig, apiUrl: BASE }));
    const viaApi = (...args) => skillCli(apiConfig, args);
    const briefFile = join(dir, 'brief.json');
    const made = await viaApi('terms', '--out', briefFile, '--title', 'How did each settled job pay out?', '--deliverable', 'A table of settled jobs: released early and paid at settlement',
      '--criteria', 'every settled job listed|amounts taken from the receipts', '--posted', '--customer', customer, '--price', '3', '--budget', '1');
    const briefHash = made.termsHash;
    const reportBody = '# Settled jobs\n\nTwo jobs settled. In each one the early release and the settlement add up to the price.\n\n| Job | Early | At settlement |\n|---|---|---|\n| 1 | 1.00 | 2.00 |\n';
    const reportFile = join(dir, 'report.md');
    writeFileSync(reportFile, reportBody);
    const reportHash = keccak256(toBytes(reportBody));

    const tooEarly = await viaApi('publish', '--file', briefFile);
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.error, 'not_on_chain');
    assert.equal((await publish(toBytes('hello'))).status, 404);
    assert.equal((await publish(new Uint8Array(300 * 1024))).status, 413);

    const reportJob = await postedIdOf(customer, salt(22));
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(22), u('3'), u('1'), briefHash, await deadlineIn(86400)], customer);
    const published = await viaApi('publish', '--file', briefFile);
    assert.equal(published.ok, true);
    assert.equal(published.kind, 'terms');
    assert.deepEqual(published.jobs, [reportJob]);
    assert.equal((await viaApi('publish', '--file', briefFile)).alreadyPublished, true);
    const servedBrief = await fetch(`${BASE}/api/documents/${briefHash}`);
    assert.equal(servedBrief.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(keccak256(new Uint8Array(await servedBrief.arrayBuffer())), briefHash);
    assert.equal((await get(`/api/documents/0x${'12'.repeat(32)}`)).status, 404);

    const board = (await get('/api/jobs?status=posted')).body.jobs;
    assert.equal(board.find((j) => j.jobId === reportJob).title, 'How did each settled job pay out?');
    const fetchedBrief = join(dir, 'fetched-brief.json');
    const brief = await viaApi('brief', '--job', reportJob, '--out', fetchedBrief);
    assert.equal(brief.ok, true);
    assert.equal(brief.hashChecked, true);
    assert.equal(readFileSync(fetchedBrief, 'utf8'), readFileSync(briefFile, 'utf8'));
    await write(vault, 'claimJob', [reportJob, briefHash], claimer);
    await write(vault, 'startWork', [reportJob], claimer);
    assert.equal((await viaApi('report', '--job', reportJob)).error, 'not_delivered');
    await write(vault, 'submitDelivery', [reportJob, reportHash], claimer);
    assert.equal((await viaApi('report', '--job', reportJob)).error, 'not_published');
    assert.equal((await viaApi('publish', '--file', reportFile)).kind, 'delivery');
    const fetchedReport = join(dir, 'fetched-report.md');
    const report = await viaApi('report', '--job', reportJob, '--out', fetchedReport);
    assert.equal(report.hashChecked, true);
    assert.equal(readFileSync(fetchedReport, 'utf8'), reportBody);
    await write(vault, 'acceptDelivery', [reportJob], customer);
    const rd = await job(reportJob);
    assert.deepEqual(rd.documents.brief.acceptanceCriteria, ['every settled job listed', 'amounts taken from the receipts']);
    assert.deepEqual([rd.documents.terms.hash, rd.documents.delivery.hash], [briefHash, reportHash]);
    const reports = (await get('/api/reports')).body;
    assert.equal(reports.total, 1);
    assert.deepEqual([reports.reports[0].jobId, reports.reports[0].status, reports.reports[0].brief.title], [reportJob, 'Accepted', 'How did each settled job pay out?']);
    assert.equal(reports.reports[0].excerpt, 'Two jobs settled. In each one the early release and the settlement add up to the price.');
    ok('field reports: brief and report published only when a job carries their hash, served as checked bytes, listed with the job');

    // ── the gate: who JobVault proved to be a holder, by its own calls ──
    // A call through a contract: relay (a holder) sends to a forwarder (also given a handle),
    // which claims a posted job. JobVault sees the forwarder; the outer To is the forwarder.
    const fwdHash = await wallet.sendTransaction({ account: admin, data: FORWARDER_BYTECODE });
    const forwarder = getAddress((await mined(fwdHash)).contractAddress);
    await write(registry, 'setHandle', [forwarder, 'proxyco'], admin);
    const viaProxy = await postedIdOf(customer, salt(23));
    await write(usdt, 'approve', [vault.address, u('2')], customer);
    await write(vault, 'postJob', [salt(23), u('2'), u('2'), terms, await deadlineIn(86400)], customer);
    const proxied = await mined(
      await wallet.sendTransaction({
        account: relayer,
        to: forwarder,
        data: concat([vault.address, encodeFunctionData({ abi: vault.abi, functionName: 'claimJob', args: [viaProxy, terms] })]),
      }),
    );
    assert.equal(getAddress(proxied.to), forwarder);
    assert.equal((await job(viaProxy)).operator.address, forwarder);

    // dora holds an Agent ID but only ever cancels a job made for her: nothing she calls checks it.
    const doraJob = await jobIdOf(operator, salt(30));
    await write(vault, 'createJob', [salt(30), dora, operator, u('2'), u('2'), terms, await deadlineIn(86400)], operator);
    await write(vault, 'cancel', [doraJob], dora);

    // grace funds before the window opens, then inside it only declines and accepts.
    const { id: graceJob, funded: graceFunded } = await fundedJob(31, operator, grace, '2');
    await skip(10);
    const graceFundTs = Number((await pub.getBlock({ blockNumber: graceFunded.blockNumber })).timestamp);
    await ask(graceJob, '0.3');
    await decline(graceJob, 1, '0', ZERO_HASH, grace);
    await write(vault, 'startWork', [graceJob], operator);
    await write(vault, 'submitDelivery', [graceJob, `0x${'d0'.repeat(32)}`], operator);
    await write(vault, 'acceptDelivery', [graceJob], grace);

    // A wallet with no Agent ID tries and fails: it must not be counted anywhere.
    await assert.rejects(write(vault, 'createJob', [salt(9), customer, stranger, u('3'), u('3'), terms, await deadlineIn(86400)], stranger));
    await sync();

    const gate = (await get('/api/gate')).body;
    assert.equal(gate.chainId, 31337);
    assert.deepEqual(gate.contracts, [vault.address]);
    assert.deepEqual(gate.holders.map((h) => h.address), [operator, customer, frank, claimer, grace]); // in order of first qualifying call
    assert.deepEqual(gate.holders.map((h) => h.qualifiedBy), ['JobCreated', 'JobFunded', 'JobFunded', 'JobClaimed', 'JobFunded']);
    assert.deepEqual(gate.holders.map((h) => h.agentIdHash), ['alice', 'carol', 'frank', 'erin', 'grace'].map((h) => keccak256(toBytes(h))));
    assert.deepEqual(gate.holders.slice(0, 2).map((h) => h.firstTx), [operatorFirst.transactionHash, customerFirst.transactionHash]);
    assert.equal(gate.count, 5);
    assert.equal(gate.reached, false);
    for (const who of [admin, dora, relayer, forwarder, stranger]) assert.ok(!gate.holders.some((h) => h.address === who), `${who} must not count`);
    assert.equal(gate.sendersNotCounted, 2); // the admin (holder 'safeco', admin calls only) and dora (cancel only)
    assert.equal(gate.indirectCalls, 1);
    for (const h of gate.holders) {
      const tx = await pub.getTransaction({ hash: h.firstTx });
      assert.equal(getAddress(tx.from), h.address);
      assert.equal(getAddress(tx.to), vault.address);
      assert.equal(h.firstTxContract, 'JobVault');
      assert.equal(Number(tx.blockNumber), h.firstBlock);
      assert.equal(h.firstTxUrl, `https://explorer.example/tx/${h.firstTx}`);
    }
    assert.match(gate.method, /Nothing is looked up now/);
    ok('gate: counts the wallets JobVault checked as holders in their own direct calls; not admin-only, cancel-only, indirect or failed senders');

    // Inside a window that opens after grace funded, she only declined and accepted: not counted.
    const windowed = await createApi({ cfg: { ...cfg, windowStart: graceFundTs + 5 }, db: built.db, client: built.client, indexer: built.indexer, documents: built.documents }).gate();
    assert.deepEqual(windowed.holders.map((h) => [h.address, h.qualifiedBy]), [[operator, 'AdvanceRequested']]);
    assert.equal(windowed.sendersNotCounted, 1); // grace
    ok('gate: a wallet that only declined and accepted inside the window is not counted');

    // erin's Agent ID lapses after she qualified, and then the registry goes down: no change.
    await write(registry, 'clear', [claimer], admin);
    built.db.run('DELETE FROM holders');
    const lapsed = (await get('/api/gate')).body;
    assert.equal(lapsed.count, 5);
    const erinRow = lapsed.holders.find((h) => h.address === claimer);
    assert.deepEqual([erinRow.agentId, erinRow.agentIdHash], [null, keccak256(toBytes('erin'))]); // no handle now; the proof stands
    await write(registry, 'setBroken', [true], admin);
    built.db.run('DELETE FROM holders');
    const down = (await get('/api/gate')).body;
    assert.equal(down.count, 5);
    assert.deepEqual(down.holders.map((h) => h.address), gate.holders.map((h) => h.address));
    await write(registry, 'setBroken', [false], admin);
    await write(registry, 'setHandle', [claimer, 'erin'], admin);
    built.db.run('DELETE FROM holders');
    ok('gate: an ID that lapses after qualifying still counts, and a registry outage changes nothing');

    // ── stats, jobs, credit, quote and rules over the whole history ──
    const stats = (await get('/api/stats')).body;
    assert.equal(stats.jobs.total, 11);
    assert.deepEqual(
      [stats.jobs.byStatus.Accepted, stats.jobs.byStatus.Refunded, stats.jobs.byStatus.Cancelled, stats.jobs.byStatus.Funded, stats.jobs.byStatus.Posted],
      [6, 2, 2, 1, 0],
    );
    assert.deepEqual(stats.jobs.byAdvanceStatus, { None: 4, Asked: 0, Declined: 0, Withdrawn: 0, Released: 0, Settled: 3, WrittenOff: 1, Lapsed: 0, NoRelease: 3 });
    assert.deepEqual(stats.jobs.byRefundReason, { operator: 1, idleClaim: 0, timeout: 1, ruling: 0 });
    const a = stats.advances;
    assert.equal(a.withdrawals, 0);
    assert.deepEqual(
      [a.jobsWithAsk, a.asks, a.declines, a.declinesWithSuggestion, a.releases, a.releasesInFull, a.settled, a.writtenOff, a.penalties],
      [7, 10, 4, 1, 4, 3, 3, 1, 1],
    );
    assert.deepEqual([a.released.usdt, a.releasedThenSettled.usdt, a.principalWrittenOff.usdt, a.outstanding.usdt], ['4.20', '3.00', '1.20', '0.00']);
    assert.equal(stats.settledVolume.usdt, '16.00');
    assert.deepEqual([stats.vault.escrowed.usdt, stats.vault.outstanding.usdt, stats.vault.lifetimeWrittenOff.usdt, stats.vault.acceptingJobs], ['2.00', '0.00', '1.20', true]);
    assert.equal(stats.holdersInteracted, 5);
    ok('stats: jobs by status and by early-release status, asks, declines, releases, settled and written off, totals');

    const jobs = (await get('/api/jobs')).body;
    assert.equal(jobs.total, 11);
    assert.equal(jobs.jobs[0].jobId, graceJob); // newest first
    assert.deepEqual([jobs.jobs[0].operator.agentId, jobs.jobs[0].customer.agentId], ['alice.ai', 'grace.ai']);
    assert.deepEqual((await get('/api/jobs?status=open')).body.jobs.map((j) => j.jobId), [viaProxy]);
    assert.equal((await get('/api/jobs?status=accepted')).body.total, 6);
    assert.equal((await get('/api/jobs?advance=settled')).body.total, 3);
    assert.equal((await get(`/api/jobs?party=${frank}`)).body.total, 1);
    assert.equal((await get(`/api/jobs?party=${stranger}`)).body.total, 0);
    assert.equal((await get('/api/jobs?status=bogus')).status, 400);
    assert.equal((await get('/api/jobs?advance=bogus')).status, 400);
    assert.equal((await get('/api/jobs?party=carol.ai')).status, 400);
    assert.equal((await get(`/api/jobs/0x${'11'.repeat(32)}`)).status, 404);
    assert.equal((await get('/api/jobs/nonsense')).status, 400);
    ok('jobs: listing, filters by status, early-release status and address; names refused');

    const credit = (await get(`/api/credit/${operator}`)).body;
    assert.deepEqual([credit.hasAgentId, credit.agentId, credit.agentIdHash], [true, 'alice.ai', keccak256(toBytes('alice'))]);
    // Two credits (carol, frank) and one penalty: min(85%, 50% + 2 × 5%) − 15% = 45%.
    assert.deepEqual(
      [credit.rateBps, credit.limit.usdt, credit.headroom.usdt, credit.outstanding.usdt, credit.lostPrincipal.usdt],
      [4500, '2.80', '1.60', '0.00', '1.20'],
    );
    assert.deepEqual([credit.creditedRepayments, credit.creditedFromCustomers, credit.repayments, credit.writeOffs, credit.penalties], [2, 2, 2, 1, 1]);
    assert.deepEqual(credit.rateHistory.map((h) => [h.rateBps, h.jobId]), [[5000, null], [5500, job1], [4000, job2], [4500, jobX]]);
    assert.match(credit.rateHistory[2].reason, /^write-off of 1 USDT or more/);
    assert.deepEqual(credit.earlyReleases.map((r) => [r.jobId, r.amount.usdt, r.status]), [[job2, '1.20', 'WrittenOff'], [jobX, '1.00', 'Settled'], [job1, '1.00', 'Settled']]);
    const custCredit = (await get(`/api/credit/${customer}`)).body;
    const ac = custCredit.asCustomer;
    assert.deepEqual(
      [ac.jobsFundedOrPosted, ac.accepted, ac.refunded, ac.declines, ac.releasesGranted, ac.releasedTotal.usdt, ac.creditsGranted, ac.writeOffs, ac.lostPrincipal.usdt],
      [8, 4, 2, 3, 3, '3.20', 2, 1, '1.20'],
    );
    assert.equal(custCredit.writeOffsAsCustomer, 1);
    assert.equal((await get(`/api/credit/${stranger}`)).body.hasAgentId, false);
    assert.equal((await get('/api/credit/alice.ai')).status, 400);
    ok('credit: the Agent ID record, the customer side, rate history with the job behind each change, and early releases');

    // alice: 45% rate, 1.60 headroom. On 3.00 the rate binds; on 5.00 the headroom does.
    const quote = (await get(`/api/quote?operator=${operator}&customer=${customer}&price=3`)).body;
    assert.deepEqual([quote.blocked, quote.limitedBy, quote.cap.usdt, quote.steps.rate.usdt, quote.steps.headroom.usdt], [null, 'rate', '1.35', '1.35', '1.60']);
    assert.deepEqual([quote.ifWalkAway.customerRecovers.usdt, quote.ifWalkAway.keptByOperator.usdt, quote.ifReleasedInFull.atSettlement.usdt], ['1.65', '1.35', '1.65']);
    const quote5 = (await get(`/api/quote?operator=${operator}&price=5`)).body;
    assert.deepEqual([quote5.limitedBy, quote5.cap.usdt], ['headroom', '1.60']);
    assert.equal((await get(`/api/quote?operator=${operator}&price=3&budget=0.05`)).body.blocked.code, 'too_small');
    assert.equal((await get(`/api/quote?operator=${stranger}&price=3`)).body.blocked.code, 'no_agent_id');
    assert.equal((await get(`/api/quote?operator=${operator}&customer=${operator}&price=3`)).body.blocked.code, 'same_agent_id');
    assert.equal((await get(`/api/quote?operator=${operator}&price=9`)).body.blocked.code, 'price_out_of_range');
    assert.equal((await get(`/api/quote?operator=${operator}&price=abc`)).status, 400);
    ok('quote: the cap a new job would allow, the term that binds it, and why no ask would be possible');

    const rules = (await get('/api/rules')).body;
    assert.deepEqual([rules.jobVault.address, rules.jobVault.paused, rules.safe.address], [vault.address, false, admin]);
    assert.deepEqual([rules.jobVault.jobPrice.min.usdt, rules.jobVault.jobPrice.max.usdt, rules.jobVault.jobPrice.hardCeiling.usdt], ['2.00', '5.00', '20.00']);
    assert.deepEqual([rules.jobVault.escrowed.usdt, rules.jobVault.outstanding.usdt, rules.jobVault.lifetimeWrittenOff.usdt], ['2.00', '0.00', '1.20']);
    const r = rules.perId;
    assert.deepEqual([r.starterLimit.usdt, r.limitStep.usdt, r.maxLimit.usdt, r.minAdvance.usdt, r.minCreditPrincipal.usdt], ['1.80', '0.50', '10.00', '0.10', '1.00']);
    assert.deepEqual([r.pairCreditCap, r.maxCreditsGranted, r.startingRateBps, r.stepBps, r.penaltyBps, r.floorBps, r.capBps], [1, 3, 5000, 500, 1500, 3000, 8500]);
    assert.deepEqual([rules.negotiation.maxAsks, rules.negotiation.minReleaseBps, rules.negotiation.releasesPerJob], [3, 2500, 1]);
    assert.deepEqual(rules.safe.powers.map((p) => p.function), ['setPaused', 'setMaxJobPayment', 'transferAdmin / acceptAdmin', 'resolveDispute', 'refund', 'cancel / cancelPosted']);
    assert.equal(rules.fees, 'Floatline charges no protocol fee; each user pays BSC network gas.');
    // Round 2 (spec 19, A15 to A17): the claim start grace read from JobVault, the operator's
    // withdrawal of its own ask, and no ruling by a Safe that is a party to the job.
    assert.equal(rules.jobVault.claimStartGraceSeconds, Number(await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'CLAIM_START_GRACE' })));
    assert.equal(rules.jobVault.claimStartGraceSeconds, 3600);
    assert.deepEqual([rules.negotiation.operatorCanWithdraw, rules.signers.withdraw], [true, 'operator, its own open ask']);
    assert.match(rules.negotiation.withdraw, /^The operator can withdraw its own open ask \(withdrawAsk\) while the job is Funded or InProgress, also after the deadline\..*counts toward the 3 asks/);
    assert.match(rules.signers.refund, /customer also on a claimed posted job the operator has not started, with nothing released, 1 hour after the claim$/);
    assert.equal(rules.safe.canRuleAsParty, false);
    assert.ok(rules.safe.cannot.includes('rule on a dispute in a job it is itself a party to, as the customer or the operator'));
    assert.match(rules.safe.powers.find((p) => p.function === 'resolveDispute').limit, /cannot rule on a job where the Safe is itself the customer or the operator\.$/);
    assert.equal(rules.signers.disputeRuling, 'Safe, never on a job where the Safe is the customer or the operator');
    const moved = await fetch(`${BASE}/api/pool`, { redirect: 'manual' });
    assert.equal(moved.status, 301);
    assert.equal(new URL(moved.headers.get('location'), BASE).pathname, '/api/rules');
    assert.equal((await get('/api/pool/history')).status, 404);
    ok('rules: the limits JobVault enforces and the Safe powers; /api/pool answers 301 to /api/rules, /api/pool/history is gone');

    // ── the skill lists jobs through the API when config.apiUrl is set ──
    const listed = await viaApi('jobs', '--mine', operator);
    assert.equal(listed.source, 'api');
    assert.equal(listed.total, 7);
    assert.equal(listed.jobs[0].jobId, graceJob);
    assert.equal((await viaApi('jobs', '--open')).total, 1);
    assert.equal((await viaApi('jobs', '--customer', customer, '--status', 'accepted')).total, 4);
    assert.equal((await viaApi('jobs', '--operator', customer)).total, 0);
    ok('skill CLI: jobs come from the API when apiUrl is configured');

    // ── a batch: one transaction releases on two jobs, another settles both ──
    // The customer is a wallet contract that makes several calls in one transaction, as a Safe
    // or a smart wallet does. Each job's receipt lists only its own payouts and its own
    // operator's rate change.
    const bwArt = compileBatchWallet(dir);
    const bwDeployed = await mined(await wallet.deployContract({ abi: bwArt.abi, bytecode: bwArt.bytecode, account: admin }));
    const bw = { address: getAddress(bwDeployed.contractAddress), abi: bwArt.abi };
    await write(registry, 'setHandle', [bw.address, 'batchco'], admin);
    await write(usdt, 'mint', [bw.address, u('6')], admin);
    const vaultCall = (functionName, args) => [vault.address, encodeFunctionData({ abi: vault.abi, functionName, args })];
    const approveCall = (amount) => [usdt.address, encodeFunctionData({ abi: usdt.abi, functionName: 'approve', args: [vault.address, u(amount)] })];
    const batch = (calls) => write(bw, 'exec', [calls.map((c) => c[0]), calls.map((c) => c[1])], relayer);
    const batchA = await jobIdOf(operator, salt(40)); // alice
    const batchB = await jobIdOf(dora, salt(41)); // dora
    await write(vault, 'createJob', [salt(40), bw.address, operator, u('3'), u('3'), terms, await deadlineIn(86400)], operator);
    await write(vault, 'createJob', [salt(41), bw.address, dora, u('3'), u('3'), terms, await deadlineIn(86400)], dora);
    await batch([approveCall('3'), vaultCall('fund', [batchA]), approveCall('3'), vaultCall('fund', [batchB])]);
    await ask(batchA, '1');
    await ask(batchB, '1', ZERO_HASH, dora);
    const releasedBoth = await batch([vaultCall('releaseAdvance', [batchA, 1, u('1'), ZERO_HASH]), vaultCall('releaseAdvance', [batchB, 1, u('1'), ZERO_HASH])]);
    for (const [id, op] of [[batchA, operator], [batchB, dora]]) {
      await write(vault, 'startWork', [id], op);
      await write(vault, 'submitDelivery', [id, `0x${'e1'.repeat(32)}`], op);
    }
    const settledBoth = await batch([vaultCall('acceptDelivery', [batchA]), vaultCall('acceptDelivery', [batchB])]);
    const fromVault = (r) => r.logs.filter((l) => getAddress(l.address) === usdt.address && l.topics[1] === `0x${vault.address.slice(2).toLowerCase().padStart(64, '0')}`);
    assert.equal(fromVault(releasedBoth).length, 2); // the batch really paid out for two jobs in each transaction
    assert.equal(fromVault(settledBoth).length, 2);
    const dA = await job(batchA);
    const dB = await job(batchB);
    for (const [d, op] of [[dA, operator], [dB, dora]]) {
      assert.deepEqual(
        d.receipt.steps.map((s) => [s.kind, s.tx, s.transfers.map((t) => [t.fromLabel, t.toLabel, t.to, t.amount.usdt])]),
        [
          ['release', releasedBoth.transactionHash, [['JobVault', 'Operator', op, '1.00']]],
          ['settlement', settledBoth.transactionHash, [['JobVault', 'Operator', op, '2.00']]],
        ],
      );
      assert.deepEqual([d.receipt.paidOut.usdt, d.receipt.addsUpToPrice, d.settlement.credited], ['3.00', true, true]);
    }
    // alice: three credits and one penalty, min(85%, 50% + 3 × 5%) − 15% = 50%; dora: her own.
    assert.deepEqual(dA.creditChange, { beforeBps: 4500, afterBps: 5000 });
    assert.deepEqual(dB.creditChange, { beforeBps: 5000, afterBps: 5500 });
    const lastRateChange = async (who) => {
      const h = (await get(`/api/credit/${who}`)).body.rateHistory.at(-1);
      return [h.rateBps, h.jobId, h.tx, h.reason];
    };
    assert.deepEqual(await lastRateChange(operator), [5000, batchA, settledBoth.transactionHash, 'credited settlement (+5 points)']);
    assert.deepEqual(await lastRateChange(dora), [5500, batchB, settledBoth.transactionHash, 'credited settlement (+5 points)']);
    ok('a batch: one transaction releases on two jobs and one settles both; each receipt adds up to its own price and each rate change is its own');

    // ── delivered jobs: the exits, not walk-away numbers ──
    await write(usdt, 'mint', [customer, u('6')], admin);
    const { id: quiet } = await fundedJob(42, operator, customer, '3');
    const { id: fought } = await fundedJob(43, operator, customer, '3');
    await ask(quiet, '0.5');
    await release(quiet, 1, '0.5');
    for (const id of [quiet, fought]) {
      await write(vault, 'startWork', [id], operator);
      await write(vault, 'submitDelivery', [id, `0x${'e2'.repeat(32)}`], operator);
    }
    await write(vault, 'dispute', [fought], customer);
    const exitsOf = async (id) => {
      const n = (await job(id)).negotiation;
      assert.equal(n.ifWalkAway, null);
      return n.exits;
    };
    const can = (e) => Object.fromEntries(e.moves.map((m) => [m.call, m.available]));
    let eq = await exitsOf(quiet);
    assert.deepEqual([eq.reviewOpen, eq.disputed, eq.inEscrow.usdt], [true, false, '2.50']);
    assert.deepEqual(can(eq), { acceptDelivery: true, dispute: true, finalizeDelivery: false, refund: true, resolveDispute: false });
    assert.match(eq.line, /If the customer does nothing for the 3 days, the operator can then finalize for the 2\.50 USDT left in escrow\./);
    assert.match(eq.moves.find((m) => m.call === 'refund').effect, /the 0\.50 USDT released early is written off against the operator's Agent ID/);
    let ef = await exitsOf(fought);
    assert.deepEqual([ef.reviewOpen, ef.disputed, ef.safeIsParty, ef.inEscrow.usdt], [true, true, false, '3.00']);
    assert.deepEqual(can(ef), { acceptDelivery: true, dispute: false, finalizeDelivery: false, refund: true, resolveDispute: true });
    assert.match(ef.line, /stays in JobVault until the customer accepts, the operator refunds, or the Safe rules\. No deadline applies to the ruling\.$/);
    assert.equal(ef.moves.find((m) => m.call === 'resolveDispute').because, null);
    await skip(3 * 86400 + 60);
    eq = await exitsOf(quiet);
    assert.deepEqual(can(eq), { acceptDelivery: true, dispute: false, finalizeDelivery: true, refund: true, resolveDispute: false });
    assert.match(eq.line, /review period ended with no dispute/);
    // Without the chain's time, neither move that depends on the review period is offered.
    const eqDark = (await (await noChainClock()).jobDetail(quiet)).negotiation.exits;
    assert.deepEqual(can(eqDark), { acceptDelivery: true, dispute: false, finalizeDelivery: false, refund: true, resolveDispute: false });
    for (const call of ['dispute', 'finalizeDelivery']) {
      assert.equal(eqDark.moves.find((m) => m.call === call).because, `${NO_CHAIN_TIME}, so whether the 3-day review period has ended is unknown.`);
    }
    assert.match(eqDark.line, /^Delivered\. The chain's time could not be read just now, so whether the 3-day review period has ended is unknown\./);
    ef = await exitsOf(fought);
    assert.deepEqual(can(ef), { acceptDelivery: true, dispute: false, finalizeDelivery: false, refund: true, resolveDispute: true });
    // The flags agree with JobVault: a disputed delivery cannot be finalized; a silent one can.
    await assert.rejects(simulate(vault, 'finalizeDelivery', [fought], operator), /AlreadyDisputed/);
    await assert.rejects(simulate(vault, 'dispute', [quiet], customer), /ReviewPeriodOver/);
    await write(vault, 'finalizeDelivery', [quiet], operator);
    assert.deepEqual([(await job(quiet)).status, (await job(quiet)).negotiation.exits], ['Accepted', null]);
    ok('delivered jobs: no walk-away numbers; accept, dispute in the review period, finalize after 3 silent days (not offered with the chain time unread), and a dispute holds the escrow');

    // ── round 2: the operator withdraws its own ask (spec 19, A16) ──
    await write(usdt, 'mint', [customer, u('20')], admin);
    const moveLabels = (d) => d.negotiation.thread.map((t) => (t.type === 'move' ? t.label : t.kind));
    const { id: wd } = await fundedJob(60, operator, customer, '3');
    await ask(wd, '1');
    let dwd = await job(wd);
    assert.deepEqual([dwd.advance.status, dwd.negotiation.openAskNo, dwd.negotiation.canWithdraw], ['Asked', 1, true]);
    const withdrawTx = await write(vault, 'withdrawAsk', [wd, 1], operator);
    dwd = await job(wd);
    assert.deepEqual(
      [dwd.advance.status, dwd.negotiation.status, dwd.advance.asks, dwd.negotiation.openAsk.usdt, dwd.negotiation.openAskNo, dwd.negotiation.canWithdraw],
      ['Withdrawn', 'Withdrawn', 1, '0.00', null, false],
    );
    assert.deepEqual([dwd.negotiation.releasableNow.askBlocker, dwd.negotiation.releasableNow.releaseBlocker], [0, 8]);
    assert.deepEqual(moveLabels(dwd), ['funded', 'Ask #1', 'Withdrawn']);
    const [wAsk, wMove] = dwd.negotiation.thread.filter((t) => t.type === 'move');
    assert.equal(wAsk.outcome, 'withdrawn');
    assert.deepEqual(
      [wMove.kind, wMove.role, wMove.actor.address, wMove.actor.agentId, wMove.askNo, wMove.amount.usdt, wMove.asked.usdt, wMove.cap, wMove.rateBps, wMove.note.status, wMove.tx],
      ['withdraw', 'operator', operator, 'alice.ai', 1, '1.00', '1.00', null, null, 'none', withdrawTx.transactionHash],
    );
    assert.deepEqual(dwd.timeline.map((e) => e.event).slice(-2), ['AdvanceRequested', 'AdvanceWithdrawn']);
    assert.deepEqual((await get('/api/jobs?advance=withdrawn')).body.jobs.map((j) => j.jobId), [wd]);
    await assert.rejects(simulate(vault, 'releaseAdvance', [wd, 1, u('1'), ZERO_HASH], customer), /NoOpenAsk/);
    ok('withdraw: the operator takes back its open ask; status Withdrawn, a withdraw move in the thread, nothing left to release');

    // Asked again after the withdrawal: declined with a suggestion, asked a third time, released.
    await ask(wd, '0.8');
    dwd = await job(wd);
    assert.deepEqual([dwd.advance.status, dwd.negotiation.openAskNo, dwd.negotiation.canWithdraw], ['Asked', 2, true]);
    await decline(wd, 2, '0.6');
    assert.equal((await job(wd)).advance.status, 'Declined'); // the last move is the customer's decline
    await ask(wd, '0.6');
    await release(wd, 3, '0.6');
    dwd = await job(wd);
    assert.equal(dwd.advance.status, 'Released');
    assert.deepEqual(moveLabels(dwd), ['funded', 'Ask #1', 'Withdrawn', 'Ask #2', 'Suggested 0.60', 'Accepted the suggestion', 'Released all']);
    assert.deepEqual(dwd.negotiation.thread.filter((t) => t.kind === 'ask').map((t) => t.outcome), ['withdrawn', 'declined', 'released']);
    // A decline, then the next ask withdrawn: Withdrawn, the last move. withdrawAsk has no
    // deadline check, so an ask that lapsed at the deadline can still be withdrawn.
    const { id: wd2 } = await fundedJob(61, operator, customer, '3', '3', await deadlineIn(3600 + 60));
    await ask(wd2, '0.5');
    await decline(wd2, 1, '0');
    assert.equal((await job(wd2)).advance.status, 'Declined');
    await ask(wd2, '0.5');
    await write(vault, 'withdrawAsk', [wd2, 2], operator);
    assert.equal((await job(wd2)).advance.status, 'Withdrawn');
    await ask(wd2, '0.4');
    await skip(3700);
    let dwd2 = await job(wd2);
    assert.deepEqual([dwd2.advance.status, dwd2.negotiation.canWithdraw, dwd2.negotiation.releasableNow.askBlocker], ['Lapsed', true, 3]);
    await write(vault, 'withdrawAsk', [wd2, 3], operator);
    dwd2 = await job(wd2);
    assert.deepEqual([dwd2.advance.status, dwd2.advance.asks, dwd2.negotiation.canWithdraw], ['Withdrawn', 3, false]);
    assert.deepEqual(dwd2.negotiation.thread.filter((t) => t.kind === 'ask').map((t) => t.outcome), ['declined', 'withdrawn', 'withdrawn']);
    ok('withdraw: asked again after a withdrawal and released; Declined and Withdrawn follow the last move; a lapsed ask can still be withdrawn');

    // ── round 2: a claim left idle (spec 19, A15) ──
    // erin claims carol's posted job and asks, but never starts work. An hour after the claim
    // the customer can take the full price back.
    const claimedAtOf = async (id) => Number(await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'claimedAt', args: [id] }));
    const idle = await postedIdOf(customer, salt(62));
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(62), u('3'), u('3'), terms, await deadlineIn(86400)], customer);
    const idleClaimed = await write(vault, 'claimJob', [idle, terms], claimer);
    const claimTs = Number((await pub.getBlock({ blockNumber: idleClaimed.blockNumber })).timestamp);
    assert.equal(await claimedAtOf(idle), claimTs);
    const graceEnds = new Date((claimTs + 3600) * 1000).toISOString();
    await ask(idle, '1', ZERO_HASH, claimer);
    let di = await job(idle);
    let ir = di.negotiation.idleClaimRefund;
    assert.deepEqual([ir.by, ir.call, ir.possibleFrom, ir.possibleNow, ir.rule], ['customer', 'refund', graceEnds, false, 'idleClaim']);
    assert.ok(ir.secondsLeft > 3500 && ir.secondsLeft <= 3600, `secondsLeft ${ir.secondsLeft}`);
    assert.match(ir.line, /If work has still not started and nothing is released one hour after the claim, the customer can refund and get the full 3\.00 USDT back\.$/);
    assert.equal(di.negotiation.canWithdraw, true);
    await assert.rejects(simulate(vault, 'refund', [idle], customer), /NotAuthorized/); // JobVault agrees: not yet
    await skip(3600);
    ir = (await job(idle)).negotiation.idleClaimRefund;
    assert.deepEqual([ir.possibleFrom, ir.possibleNow, ir.secondsLeft, ir.rule], [graceEnds, true, 0, 'idleClaim']);
    assert.match(ir.line, /the customer can refund now and get the full 3\.00 USDT back\. Nothing is written off\.$/);
    await simulate(vault, 'refund', [idle], customer); // and now it would pass
    // The time comes from the index's claim, not a live read: with JobVault's claimedAt and
    // CLAIM_START_GRACE unreadable the answer is the same, not one that looks closed.
    const noClaimReads = new Proxy(built.client, {
      get: (t, k) =>
        k === 'readContract'
          ? (a) => (['claimedAt', 'CLAIM_START_GRACE'].includes(a.functionName) ? Promise.reject(new Error('read timed out')) : t.readContract(a))
          : t[k],
    });
    const blind = createApi({ cfg, db: built.db, client: noClaimReads, indexer: built.indexer, documents: built.documents });
    assert.deepEqual((await blind.jobDetail(idle)).negotiation.idleClaimRefund, ir);
    // Whether it is possible now needs the chain's time and JobVault's state now. Without the
    // chain's time it is not shown as possible, though this machine's clock (set to the chain's
    // time here) says the hour has passed; nor when JobVault cannot be read.
    const irDark = (await (await noChainClock()).jobDetail(idle)).negotiation.idleClaimRefund;
    assert.deepEqual([irDark.possibleFrom, irDark.possibleNow, irDark.rule], [graceEnds, false, 'idleClaim']);
    assert.match(irDark.line, /The chain's time could not be read just now, so whether an hour has passed since the claim is unknown\./);
    // This machine's clock a minute past the deadline, the chain's an hour after the claim: only
    // the chain's time can close the idle-claim answer, so it stays, not possible now.
    const irAhead = (await (await noChainClock(Date.parse(di.deadline) + 60_000)).jobDetail(idle)).negotiation.idleClaimRefund;
    assert.deepEqual(irAhead, irDark);
    const noLiveReads = new Proxy(built.client, {
      get: (t, k) =>
        k === 'readContract' ? (a) => (['releasable', 'getJob'].includes(a.functionName) ? Promise.reject(new Error('read timed out')) : t.readContract(a)) : t[k],
    });
    const unread = (await createApi({ cfg, db: built.db, client: noLiveReads, indexer: built.indexer, documents: built.documents }).jobDetail(idle)).negotiation;
    assert.deepEqual([unread.releasableNow, unread.idleClaimRefund.possibleNow], [null, false]);
    assert.match(unread.idleClaimRefund.line, /JobVault could not be read just now, so whether work has started or anything was released since is unknown\./);
    // An index that lags JobVault: synced here, then left behind. Its answers below must follow
    // what JobVault says now, not its own stale rows.
    const lagDb = openDb(':memory:');
    const lagIndexer = createIndexer({ cfg, db: lagDb, client: built.client });
    const lagApi = createApi({ cfg, db: lagDb, client: built.client, indexer: lagIndexer, documents: null });
    await lagIndexer.sync();
    assert.deepEqual((await lagApi.jobDetail(idle)).negotiation.idleClaimRefund, ir);

    // The operator withdraws its ask, then the customer refunds. Neither call reads the registry,
    // so a window holding only these two transactions counts nobody (A7).
    await skip(10); // the last transaction before these two is at least 10 seconds older
    const idleWithdrawn = await write(vault, 'withdrawAsk', [idle, 1], claimer);
    const idleRefunded = await write(vault, 'refund', [idle], customer);
    const tsOf = async (receipt) => Number((await pub.getBlock({ blockNumber: receipt.blockNumber })).timestamp);
    const [windowFrom, windowTo] = [await tsOf(idleWithdrawn), await tsOf(idleRefunded)];
    di = await job(idle);
    assert.deepEqual(
      [di.status, di.refund.reason, di.refund.customerAmount.usdt, di.refund.writtenOff.usdt, di.refund.penalty, di.advance.status],
      ['Refunded', 'idleClaim', '3.00', '0.00', false, 'NoRelease'],
    );
    assert.equal(di.negotiation.idleClaimRefund, null);
    // The lagging index still has the job Funded; JobVault has it Refunded, so nothing is offered.
    const lagIdle = await lagApi.jobDetail(idle);
    assert.deepEqual([lagIdle.status, lagIdle.negotiation.releasableNow.askBlocker, lagIdle.negotiation.idleClaimRefund], ['Funded', 2, null]);
    assert.deepEqual(moveLabels(di), ['funded', 'Ask #1', 'Withdrawn', 'refunded']);
    assert.equal(di.negotiation.thread.at(-1).reason, 'idleClaim');
    assert.equal(di.records.operator.droppedClaims, 1);
    assert.equal((await get(`/api/credit/${claimer}`)).body.droppedClaims, 1);
    assert.equal((await get(`/api/credit/${operator}`)).body.droppedClaims, 0);
    ok('idle claim: refundable from claimedAt + 1 hour by the chain clock (not shown as possible without it or JobVault), refunded in full, reason idleClaim, one dropped claim');

    const inWindow = await createApi({ cfg: { ...cfg, windowStart: windowFrom, windowEnd: windowTo }, db: built.db, client: built.client, indexer: built.indexer, documents: built.documents }).gate();
    assert.deepEqual([inWindow.count, inWindow.sendersNotCounted, inWindow.holders], [0, 2, []]); // erin withdrew, carol refunded
    assert.match(inWindow.method, /decline, withdraw an ask, dispute, refund/);
    ok('gate: withdrawing an ask and refunding an idle claim never read the registry, so neither qualifies its sender');

    // Claimed again (the refund freed erin's one claim slot) and started at once: from then on
    // there is no idle-claim refund, only the deadline and a dispute.
    const busy = await postedIdOf(customer, salt(63));
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(63), u('3'), u('3'), terms, await deadlineIn(86400)], customer);
    await write(vault, 'claimJob', [busy, terms], claimer);
    ir = (await job(busy)).negotiation.idleClaimRefund;
    assert.deepEqual([ir.possibleFrom, ir.possibleNow], [new Date(((await claimedAtOf(busy)) + 3600) * 1000).toISOString(), false]);
    await lagIndexer.sync(); // the lagging index sees the claim, not the start
    // An API that caches its live reads for 30 seconds, as one does by default, with its own index.
    // It reads the job once the hour has passed, then work starts and its index catches up: the
    // cached read (Funded, nothing released) must not win over the index that already has the start.
    const cachedDb = openDb(':memory:');
    const cachedIndexer = createIndexer({ cfg, db: cachedDb, client: built.client });
    // a new one per job, since the chain's time is cached too
    const cachedApiOf = () => createApi({ cfg: { ...cfg, cacheMs: 30_000 }, db: cachedDb, client: built.client, indexer: cachedIndexer, documents: null });
    let cachedApi = cachedApiOf();
    await skip(3600);
    await cachedIndexer.sync();
    assert.equal((await cachedApi.jobDetail(busy)).negotiation.idleClaimRefund.possibleNow, true);
    await write(vault, 'startWork', [busy], claimer);
    await cachedIndexer.sync();
    const cachedBusy = await cachedApi.jobDetail(busy);
    assert.deepEqual([cachedBusy.status, cachedBusy.negotiation.idleClaimRefund.possibleNow, cachedBusy.negotiation.idleClaimRefund.rule], ['InProgress', false, null]);
    assert.match(cachedBusy.negotiation.idleClaimRefund.line, /^Work has started, so the idle-claim refund is no longer possible\./);
    ir = (await job(busy)).negotiation.idleClaimRefund;
    assert.deepEqual([ir.possibleFrom, ir.possibleNow, ir.secondsLeft, ir.rule], [null, false, null, null]);
    assert.equal(
      ir.line,
      'Work has started, so the idle-claim refund is no longer possible. If nothing is delivered by the deadline, the customer can refund then; ' +
        'if a delivery is junk, the customer can dispute it within 3 days of delivery.',
    );
    const lagBusy = await lagApi.jobDetail(busy);
    assert.equal(lagBusy.status, 'Funded');
    assert.deepEqual(lagBusy.negotiation.idleClaimRefund, ir); // JobVault says InProgress
    await assert.rejects(simulate(vault, 'refund', [busy], customer), /NotAuthorized/);
    await write(vault, 'refund', [busy], claimer); // erin gives the job back herself
    const dbusy = await job(busy);
    assert.deepEqual([dbusy.refund.reason, dbusy.records.operator.droppedClaims], ['operator', 1]);

    // frank claims, has 1.00 released and does nothing: a release closes the idle-claim refund
    // too. After the deadline the Safe refunds: a timeout, and the release is written off.
    const paid = await postedIdOf(customer, salt(64));
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(64), u('3'), u('3'), terms, await deadlineIn(2 * 3600 + 60)], customer);
    await write(vault, 'claimJob', [paid, terms], frank);
    await ask(paid, '1', ZERO_HASH, frank);
    await lagIndexer.sync(); // the lagging index sees the ask, not the release
    // The cached API again: read after the hour, then a release that its index has and its cached
    // reads do not.
    await skip(3600);
    await cachedIndexer.sync();
    cachedApi = cachedApiOf();
    assert.equal((await cachedApi.jobDetail(paid)).negotiation.idleClaimRefund.possibleNow, true);
    await release(paid, 1, '1');
    await cachedIndexer.sync();
    const cachedPaid = (await cachedApi.jobDetail(paid)).negotiation;
    assert.deepEqual([cachedPaid.released.usdt, cachedPaid.idleClaimRefund.possibleNow, cachedPaid.idleClaimRefund.rule], ['1.00', false, null]);
    assert.match(cachedPaid.idleClaimRefund.line, /^An amount was released early, so the idle-claim refund is not possible\./);
    cachedDb.close();
    ir = (await job(paid)).negotiation.idleClaimRefund;
    assert.deepEqual([ir.possibleFrom, ir.possibleNow, ir.rule], [null, false, null]);
    assert.match(ir.line, /^An amount was released early, so the idle-claim refund is not possible\. If nothing is delivered by the deadline/);
    const lagPaid = (await lagApi.jobDetail(paid)).negotiation;
    assert.deepEqual([lagPaid.released.usdt, lagPaid.releasableNow.askBlocker], ['0.00', 4]); // JobVault has the release
    assert.deepEqual(lagPaid.idleClaimRefund, ir);
    lagDb.close();
    await assert.rejects(simulate(vault, 'refund', [paid], customer), /NotAuthorized/);
    await skip(3800);
    await write(vault, 'refund', [paid], admin);
    const dpaid = await job(paid);
    assert.deepEqual([dpaid.refund.reason, dpaid.refund.writtenOff.usdt, dpaid.records.operator.droppedClaims], ['timeout', '1.00', 0]);

    // A customer that is a wallet contract: the refund's From is whoever relays the batch, but
    // JobVault sees the wallet, which is the customer. dora's claim sat idle.
    await write(usdt, 'mint', [bw.address, u('2')], admin);
    const viaWallet = await postedIdOf(bw.address, salt(65));
    await batch([approveCall('2'), vaultCall('postJob', [salt(65), u('2'), u('2'), terms, await deadlineIn(86400)])]);
    await write(vault, 'claimJob', [viaWallet, terms], dora);
    await skip(3600);
    const walletRefund = await batch([vaultCall('refund', [viaWallet])]);
    assert.equal(getAddress((await pub.getTransaction({ hash: walletRefund.transactionHash })).from), relayer);
    const dvw = await job(viaWallet);
    assert.deepEqual([dvw.refund.reason, dvw.refund.customerAmount.usdt, dvw.records.operator.droppedClaims], ['idleClaim', '2.00', 1]);

    // erin claims 20 minutes before the deadline. The deadline comes before the hour after the
    // claim ends, so the customer's earliest refund is at the deadline, whether or not work has
    // started: JobVault allows it from min(claimedAt + CLAIM_START_GRACE, deadline). Once the
    // deadline passes, the customer's refund is the timeout refund, open now: no idle-claim
    // countdown runs on past the deadline.
    const late = await postedIdOf(customer, salt(66));
    const lateDeadline = await deadlineIn(3700);
    const deadlineIso = (d) => new Date(Number(d) * 1000).toISOString();
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(66), u('3'), u('3'), terms, lateDeadline], customer);
    await skip(Number(lateDeadline) - (await chainNow()) - 1200);
    const lateClaimTs = await tsOf(await write(vault, 'claimJob', [late, terms], claimer));
    assert.ok(Number(lateDeadline) - lateClaimTs > 1100 && Number(lateDeadline) - lateClaimTs <= 1200);
    ir = (await job(late)).negotiation.idleClaimRefund;
    assert.deepEqual([ir.possibleFrom, ir.rule, ir.possibleNow], [deadlineIso(lateDeadline), 'deadline', false]); // not claimedAt + 1 hour
    assert.ok(ir.secondsLeft > 1100 && ir.secondsLeft <= 1200, `secondsLeft ${ir.secondsLeft}`);
    assert.match(
      ir.line,
      /The deadline comes first: from the deadline the customer can refund if nothing is delivered, even if work has started\. The idle-claim refund would open only an hour after the claim, which is later\.$/,
    );
    await assert.rejects(simulate(vault, 'refund', [late], customer), /NotAuthorized/); // JobVault agrees: not before the deadline
    await skip(Number(lateDeadline) - (await chainNow()) + 60);
    assert.ok((await chainNow()) >= Number(lateDeadline) && (await chainNow()) < lateClaimTs + 3600); // past the deadline, inside the hour
    const dlate = await job(late);
    assert.deepEqual([dlate.status, dlate.negotiation.idleClaimRefund], ['Funded', null]);
    await simulate(vault, 'refund', [late], customer); // the timeout refund passes now, 40 minutes before the idle-claim hour ends
    await write(vault, 'refund', [late], customer);
    assert.deepEqual([(await job(late)).refund.reason, (await get(`/api/credit/${claimer}`)).body.droppedClaims], ['timeout', 1]);

    // erin claims exactly an hour before the deadline: the hour after the claim ends at the
    // deadline itself, so the idle-claim rule gives no earlier refund. The API names the deadline,
    // and the customer's refund at that second is a timeout refund, not a dropped claim.
    const tie = await postedIdOf(customer, salt(69));
    const tieDeadline = await deadlineIn(2 * 3600);
    await write(usdt, 'approve', [vault.address, u('2')], customer);
    await write(vault, 'postJob', [salt(69), u('2'), u('2'), terms, tieDeadline], customer);
    await rpc('evm_setNextBlockTimestamp', [`0x${(tieDeadline - 3600n).toString(16)}`]);
    await write(vault, 'claimJob', [tie, terms], claimer);
    assert.equal(await claimedAtOf(tie), Number(tieDeadline) - 3600);
    ir = (await job(tie)).negotiation.idleClaimRefund;
    assert.deepEqual([ir.possibleFrom, ir.rule, ir.possibleNow], [deadlineIso(tieDeadline), 'deadline', false]);
    assert.ok(ir.secondsLeft > 3500 && ir.secondsLeft <= 3600, `secondsLeft ${ir.secondsLeft}`);
    assert.match(
      ir.line,
      /The hour after the claim ends exactly at the deadline, so the idle-claim rule gives no earlier refund: from the deadline the customer can refund if nothing is delivered, even if work has started\.$/,
    );
    await assert.rejects(simulate(vault, 'refund', [tie], customer), /NotAuthorized/);
    // An empty block exactly at the deadline, before any refund: from that second the customer's
    // refund is the timeout refund, so there is no idle-claim answer.
    await rpc('evm_setNextBlockTimestamp', [`0x${tieDeadline.toString(16)}`]);
    await rpc('evm_mine');
    const atTie = await job(tie);
    assert.deepEqual([atTie.status, atTie.clock.now, atTie.negotiation.idleClaimRefund], ['Funded', Number(tieDeadline), null]);
    await rpc('evm_setNextBlockTimestamp', [`0x${tieDeadline.toString(16)}`]); // anvil allows a second block at that time
    await write(vault, 'refund', [tie], customer); // at the deadline: both rules allow it
    assert.deepEqual([(await job(tie)).refund.reason, (await get(`/api/credit/${claimer}`)).body.droppedClaims], ['timeout', 1]);
    ok('idle claim near the deadline: a claim 20 minutes before it, or exactly an hour before it, shows the deadline as the earliest refund, as JobVault allows');

    // The operator is a wallet contract too, and the customer's wallet forwards into it: the
    // transaction goes to the customer's wallet, but JobVault sees the operator. A minute after
    // the claim only the operator can refund, so the index must not call it an idle claim.
    const opDeployed = await mined(await wallet.deployContract({ abi: bwArt.abi, bytecode: bwArt.bytecode, account: admin }));
    const opWallet = { address: getAddress(opDeployed.contractAddress), abi: bwArt.abi };
    await write(registry, 'setHandle', [opWallet.address, 'walletop'], admin);
    await write(usdt, 'mint', [bw.address, u('2')], admin);
    const routed = await postedIdOf(bw.address, salt(67));
    await batch([approveCall('2'), vaultCall('postJob', [salt(67), u('2'), u('2'), terms, await deadlineIn(86400)])]);
    await write(opWallet, 'exec', [[vault.address], [encodeFunctionData({ abi: vault.abi, functionName: 'claimJob', args: [routed, terms] })]], relayer);
    await skip(60);
    await assert.rejects(simulate(bw, 'exec', [[vault.address], [vaultCall('refund', [routed])[1]]], relayer), /0xea8e4eb5|NotAuthorized/); // the customer could not
    const viaOperator = encodeFunctionData({ abi: opWallet.abi, functionName: 'exec', args: [[vault.address], [vaultCall('refund', [routed])[1]]] });
    const routedRefund = await batch([[opWallet.address, viaOperator]]);
    assert.equal(getAddress((await pub.getTransaction({ hash: routedRefund.transactionHash })).to), bw.address);
    const drouted = await job(routed);
    assert.deepEqual([drouted.status, drouted.refund.reason, drouted.records.operator.droppedClaims], ['Refunded', 'operator', 0]);

    // The Safe rules on the disputed delivery from above.
    await write(vault, 'resolveDispute', [fought, true], admin);
    const dfought = await job(fought);
    assert.deepEqual([dfought.refund.reason, dfought.negotiation.thread.find((t) => t.kind === 'refunded').reason], ['ruling', 'ruling']);

    const s2 = (await get('/api/stats')).body;
    assert.deepEqual(s2.jobs.byRefundReason, { operator: 3, idleClaim: 2, timeout: 4, ruling: 1 });
    assert.equal(s2.advances.withdrawals, 4);
    assert.equal(s2.jobs.byAdvanceStatus.Withdrawn, 1); // wd2
    ok('idle claim gone once work starts or after a release (also with live reads cached); refund reasons: operator, idleClaim (also via a wallet contract), timeout by the Safe, ruling');
    ok('idle claim: none shown past the deadline (the timeout refund is open); an operator refund routed through the customer\'s wallet is not an idle claim');

    // ── round 2: the Safe cannot rule its own dispute (spec 19, A17) ──
    // The Safe (it holds the Agent ID safeco) posts a job, dora delivers, the Safe disputes.
    await write(usdt, 'mint', [admin, u('3')], admin);
    const safeJob = await postedIdOf(admin, salt(68));
    await write(usdt, 'approve', [vault.address, u('3')], admin);
    await write(vault, 'postJob', [salt(68), u('3'), u('3'), terms, await deadlineIn(86400)], admin);
    await write(vault, 'claimJob', [safeJob, terms], dora);
    await write(vault, 'startWork', [safeJob], dora);
    await write(vault, 'submitDelivery', [safeJob, `0x${'e3'.repeat(32)}`], dora);
    let es = await exitsOf(safeJob);
    assert.deepEqual([es.disputed, es.safeIsParty], [false, true]);
    assert.match(es.line, /or dispute, which holds the escrow until the customer accepts, the operator refunds, or a later admin that is not a party to the job rules\./);
    await write(vault, 'dispute', [safeJob], admin);
    es = await exitsOf(safeJob);
    assert.deepEqual([es.disputed, es.safeIsParty], [true, true]);
    assert.deepEqual(can(es), { acceptDelivery: true, dispute: false, finalizeDelivery: false, refund: true, resolveDispute: false });
    assert.equal(es.moves.find((m) => m.call === 'resolveDispute').because, "The Safe is this job's customer, so JobVault refuses its ruling; only a later admin that is not a party to the job can rule.");
    assert.equal(
      es.line,
      'The customer disputed the delivery in time. The 3.00 USDT left in escrow stays in JobVault until the customer accepts, the operator refunds, or a later admin ' +
        "that is not a party to the job rules. The Safe is this job's customer, so JobVault refuses its ruling.",
    );
    for (const refundCustomer of [true, false]) await assert.rejects(simulate(vault, 'resolveDispute', [safeJob, refundCustomer], admin), /NotAuthorized/);
    ok('A17: on a job where the Safe is the customer its ruling is not offered, and JobVault agrees');

    // ── before deployment: merchant works, API says so ──
    const bareConfig = join(dir, 'bare.json');
    writeFileSync(bareConfig, JSON.stringify({ ...fileConfig, jobVault: '0x0000000000000000000000000000000000000000' }));
    const bare = createApp(loadConfig({ configPath: bareConfig, dbPath: ':memory:', catalogPath: join(dir, 'catalog.json') }));
    const bareStats = await bare.app.request('/api/stats');
    assert.equal(bareStats.status, 503);
    assert.equal((await bareStats.json()).error, 'not_deployed');
    assert.equal((await bare.app.request('/catalog')).status, 200);
    assert.equal((await (await bare.app.request('/health')).json()).contractsDeployed, false);
    ok('before deployment: merchant routes work, API routes answer "not deployed"');

    // ── finality: where the index stops ──
    // anvil's finalized tag is made up (the head minus 64), so 'auto' stays INDEX_CONFIRMATIONS
    // behind the head there. Told to use the tag, the index stops at the finalized block.
    await sync().catch(() => {});
    assert.equal((await sync()).finality, 'confirmations');
    const finDb = openDb(':memory:');
    const finRun = await createIndexer({ cfg: { ...cfg, indexFinality: 'finalized' }, db: finDb, client: built.client }).sync();
    const finalized = Number((await pub.getBlock({ blockTag: 'finalized' })).number);
    assert.ok(finalized < Number(await pub.getBlockNumber()));
    assert.deepEqual([finRun.finality, finRun.indexedThrough], ['finalized', finalized]);
    assert.ok(finDb.get('SELECT COUNT(*) AS n FROM events').n > 0);
    assert.ok(finDb.get('SELECT MAX(block) AS b FROM events').b <= finalized);
    finDb.close();
    ok("finality: the index stops at the chain's finalized block when told to use the tag, else confirmations behind the head");

    // ── a reorg: an indexed block leaves the chain ──
    // The saved hash of the last indexed block no longer matches, so the index deletes the rows
    // of the last REORG_WINDOW blocks, rebuilds the jobs they touched and reads them again.
    const rowsOf = (jobIds, txHashes) => ({
      jobs: built.db.all('SELECT * FROM jobs ORDER BY job_id').filter((r) => !jobIds.includes(r.job_id)),
      moves: built.db.all('SELECT * FROM advance_moves ORDER BY block, log_index').filter((r) => !jobIds.includes(r.job_id)),
      events: built.db.all('SELECT * FROM events ORDER BY block, log_index').filter((r) => !jobIds.includes(r.job_id)),
      txs: built.db.all('SELECT * FROM txs ORDER BY tx_hash').filter((r) => !txHashes.includes(r.tx_hash)),
    });
    const settleSync = async () => {
      await sync().catch(() => {}); // a sync a request started may still be running
      return sync();
    };
    await settleSync();
    const snap = await rpc('evm_snapshot');
    const orphan = await jobIdOf(operator, salt(50));
    const orphanTx = await write(vault, 'createJob', [salt(50), customer, operator, u('2'), u('2'), terms, await deadlineIn(86400)], operator);
    await settleSync();
    assert.equal((await get(`/api/jobs/${orphan}`)).status, 200);
    const before = rowsOf([orphan.toLowerCase()], [orphanTx.transactionHash]);
    // The rewound window holds real history, so the rebuild is tested, not only the delete.
    const windowStart = Number(orphanTx.blockNumber) - Number(REORG_WINDOW) + 1;
    assert.ok(before.events.filter((e) => e.block >= windowStart && e.job_id).length > 10);
    assert.equal(await rpc('evm_revert', [snap]), true);
    // A different block at the same height: another job takes the orphan's place.
    const replacement = await jobIdOf(operator, salt(51));
    const replacementTx = await write(vault, 'createJob', [salt(51), customer, operator, u('2'), u('2'), terms, await deadlineIn(86400)], operator);
    assert.equal(replacementTx.blockNumber, orphanTx.blockNumber);
    assert.notEqual(replacementTx.blockHash, orphanTx.blockHash);
    await settleSync();
    assert.equal((await get(`/api/jobs/${orphan}`)).status, 404);
    assert.equal(built.db.get('SELECT COUNT(*) AS n FROM events WHERE job_id = ? OR tx_hash = ?', orphan.toLowerCase(), orphanTx.transactionHash).n, 0);
    assert.equal((await get(`/api/jobs/${replacement}`)).body.status, 'Created');
    assert.deepEqual(rowsOf([replacement.toLowerCase()], [replacementTx.transactionHash]), before);
    assert.equal(built.indexer.state().indexedThrough, Number(await pub.getBlockNumber()));
    ok('reorg: an orphaned event is dropped, the replacement block is read, and every other row is rebuilt as it was');

    // A sync that stopped part way left rows past the saved block, here one from a chain that is
    // gone. The next sync drops them and reads those blocks again.
    await settleSync();
    const intact = rowsOf([], []);
    const savedBlock = replacementTx.blockNumber - 3n;
    built.db.run(
      "INSERT INTO events (block, log_index, tx_hash, ts, contract, name, job_id, args) VALUES (?, 999, ?, 0, 'JobVault', 'PauseSet', NULL, '{}')",
      Number(savedBlock) + 1, `0x${'99'.repeat(32)}`,
    );
    built.db.meta.set('lastBlock', savedBlock);
    built.db.meta.set('lastBlockHash', (await pub.getBlock({ blockNumber: savedBlock })).hash);
    await settleSync();
    assert.deepEqual(rowsOf([], []), intact);
    ok('an interrupted sync: rows past the saved block are dropped and their blocks read again');

    // A reorg that removes a withdrawal. The ask it closed sits more than REORG_WINDOW blocks
    // back, outside the rows that are deleted, so the job and its negotiation must be rebuilt
    // from the events that remain: the ask is open again, exactly as before the withdrawal.
    const { id: rw } = await fundedJob(70, operator, customer, '3');
    await ask(rw, '0.5');
    await mine(Number(REORG_WINDOW) + 6);
    await settleSync();
    const beforeWithdraw = rowsOf([], []);
    const snapW = await rpc('evm_snapshot');
    const lostWithdraw = await write(vault, 'withdrawAsk', [rw, 1], operator);
    await settleSync();
    assert.equal((await get(`/api/jobs/${rw}`)).body.advance.status, 'Withdrawn');
    assert.equal(await rpc('evm_revert', [snapW]), true);
    const fillId = await jobIdOf(operator, salt(71));
    const fillTx = await write(vault, 'createJob', [salt(71), customer, operator, u('2'), u('2'), terms, await deadlineIn(86400)], operator);
    assert.equal(fillTx.blockNumber, lostWithdraw.blockNumber);
    await settleSync();
    const drw = (await get(`/api/jobs/${rw}`)).body;
    assert.deepEqual([drw.advance.status, drw.negotiation.openAskNo, drw.negotiation.canWithdraw], ['Asked', 1, true]);
    assert.deepEqual(drw.negotiation.thread.filter((t) => t.type === 'move').map((t) => [t.kind, t.outcome]), [['ask', 'open']]);
    assert.equal(built.db.get("SELECT COUNT(*) AS n FROM advance_moves WHERE kind = 'withdraw' AND job_id = ?", rw.toLowerCase()).n, 0);
    assert.deepEqual(rowsOf([fillId.toLowerCase()], [fillTx.transactionHash]), beforeWithdraw);
    ok('reorg: a withdrawal that left the chain is undone; the ask it closed is open again and every row is rebuilt as it was');

    // ── a sync already running when a file's transaction is mined ──
    // publish brings the index up to date once before refusing a file. A sync that a request
    // started may have read the head before the transaction; publish waits for one begun later.
    // Here the running sync is held inside getLogs, after it read the head.
    const raceDb = openDb(':memory:');
    let entered;
    let openLogs;
    const inLogs = new Promise((r) => (entered = r));
    const logsOpen = new Promise((r) => (openLogs = r));
    const heldLogs = {
      getLogs: async (args) => {
        entered();
        await logsOpen;
        return built.client.getLogs(args);
      },
    };
    const raceIndexer = createIndexer({ cfg, db: raceDb, client: built.client, logsClient: heldLogs });
    const raceDocs = createDocuments({ db: raceDb, indexer: raceIndexer });
    const running = raceIndexer.sync();
    await inLogs;
    const lateTerms = Buffer.from('{"title":"Terms hashed after the sync read the head"}');
    const lateJob = await jobIdOf(operator, salt(72));
    await write(vault, 'createJob', [salt(72), customer, operator, u('2'), u('2'), keccak256(lateTerms), await deadlineIn(86400)], operator);
    const publishing = raceDocs.publish(new Uint8Array(lateTerms));
    openLogs();
    await running;
    const raced = await publishing;
    assert.deepEqual([raced.kind, raced.jobs], ['terms', [lateJob.toLowerCase()]]);
    raceDb.close();
    ok('publish: a file whose transaction was mined while a sync was running is matched, not refused');

    console.log(`\nall ${step} checks passed`);
  } finally {
    if (server) server.close();
    anvil.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
