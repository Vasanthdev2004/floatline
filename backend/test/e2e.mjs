// End-to-end test of the backend against a local anvil chain running the real contracts.
//
// It runs two jobs (one accepted with an advance and a dataset purchase, one refunded with an
// open advance), a posted job that another holder claims and one the customer withdraws, then checks the merchant's payment rules and every API route against what
// actually happened on-chain. It also checks that the merchant's receipt hash equals the one
// the skill's helper CLI computes.
//
// Needs `forge build` in ../contracts, `npm install` in ../skills/floatline, and anvil.
//   node test/e2e.mjs

import { spawn, execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { createPublicClient, createWalletClient, http, parseUnits, getAddress, keccak256, toBytes } from 'viem';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/server.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, '..', '..', 'contracts', 'out');
const SKILL_CLI = resolve(here, '..', '..', 'skills', 'floatline', 'scripts', 'floatline.mjs');
const ANVIL_PORT = 8560;
const API_PORT = 8561;
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const BASE = `http://127.0.0.1:${API_PORT}`;
const CHAIN = { id: 31337, name: 'anvil', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const u = (s) => parseUnits(s, 18);
const execFileAsync = promisify(execFile);

/// Run the skill CLI without blocking this process: the CLI calls the server that lives here.
async function skillCli(configPath, args) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [SKILL_CLI, ...args], { env: { ...process.env, FLOATLINE_CONFIG: configPath } });
    return JSON.parse(stdout);
  } catch (e) {
    return JSON.parse(e.stdout);
  }
}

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
  assert.equal(r.status, 'success', `tx ${hash} reverted`);
  return r;
}
async function deploy(name, args, from) {
  const { abi, bytecode } = artifact(name);
  const r = await mined(await wallet.deployContract({ abi, bytecode, args, account: from }));
  return { address: getAddress(r.contractAddress), abi };
}
const write = async (c, functionName, args, from) => mined(await wallet.writeContract({ address: c.address, abi: c.abi, functionName, args, account: from }));
const mine = (n) => pub.request({ method: 'anvil_mine', params: [`0x${n.toString(16)}`] });

async function get(path) {
  const res = await fetch(`${BASE}${path}`);
  return { status: res.status, body: await res.json() };
}

let step = 0;
const ok = (msg) => console.log(`  ok ${++step}  ${msg}`);

async function main() {
  const anvil = spawn(findAnvil(), ['--port', String(ANVIL_PORT), '--silent'], { stdio: 'ignore' });
  let server;
  try {
    await waitForRpc();
    const [admin, operator, customer, stranger, merchant, claimer] = (await wallet.getAddresses()).map((a) => getAddress(a));

    // ── deploy and configure ──
    const usdt = await deploy('MockUSDT', [], admin);
    const registry = await deploy('MockRegistry', [], admin);
    const vault = await deploy('JobVault', [usdt.address, registry.address, admin], admin);
    const pool = await deploy('FloatPool', [usdt.address, registry.address, admin], admin);
    const deploymentBlock = Number(await pub.getBlockNumber());
    await write(registry, 'setHandle', [operator, 'alice'], admin);
    await write(registry, 'setHandle', [customer, 'carol'], admin);
    await write(vault, 'wireFloatPool', [pool.address], admin);
    await write(pool, 'wireJobVault', [vault.address], admin);
    await write(pool, 'setCaps', [u('100'), u('2')], admin);
    await write(vault, 'setMaxJobPayment', [u('5')], admin);
    await write(pool, 'grantAdvanceEligibleCustomer', [customer], admin);
    await write(pool, 'setPaused', [false], admin);
    await write(usdt, 'mint', [admin, u('100')], admin);
    await write(usdt, 'approve', [pool.address, u('100')], admin);
    await write(pool, 'deposit', [u('100'), admin], admin);
    await write(vault, 'setPaused', [false], admin);
    await write(usdt, 'mint', [customer, u('10')], admin);
    await write(usdt, 'mint', [stranger, u('1')], admin);

    const terms = `0x${'ab'.repeat(32)}`;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 86400);
    const jobIdOf = (salt) => pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [operator, salt] });
    const salt = (n) => `0x${n.toString(16).padStart(64, '0')}`;

    // ── job 1: advance, dataset purchase, delivery, acceptance ──
    const job1 = await jobIdOf(salt(1));
    const operatorFirst = await write(vault, 'createJob', [salt(1), customer, operator, u('3'), u('3'), terms, deadline], operator);
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    const customerFirst = await write(vault, 'fund', [job1], customer); // the approve went to USDT, so it is not a gate call
    await write(pool, 'requestAdvance', [job1], operator);
    await write(vault, 'startWork', [job1], operator);
    const pay = await write(usdt, 'transfer', [merchant, u('0.25')], operator); // paid, redeemed below
    const smallPay = await write(usdt, 'transfer', [merchant, u('0.05')], operator);

    // ── set up the server ──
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
      floatPool: pool.address,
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
    const built = createApp(cfg);
    server = serve({ fetch: built.app.fetch, port: API_PORT });
    assert.equal((await get('/api/jobs/featured')).body.job, null);

    // ── merchant ──
    const catalog = await get('/catalog');
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.payTo, merchant);
    assert.deepEqual(catalog.body.datasets.map((d) => [d.id, d.priceUSDT]), [['set-a', '0.25'], ['set-b', '0.10']]);
    ok('catalog lists datasets, prices and the pay-to address');

    const q = (tx, payer) => `?tx=${tx}&payer=${payer}`;
    const early = await get(`/dataset/set-a${q(smallPay.transactionHash, operator)}`);
    assert.equal(early.status, 402);
    assert.equal(early.body.error, 'underpaid');
    const tooSoon = await get(`/dataset/set-b${q(smallPay.transactionHash, operator)}`); // 0.05 < 0.10
    assert.equal(tooSoon.body.error, 'underpaid');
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
    ok('a confirmed payment releases the dataset; receipt hash equals the skill CLI\'s');

    // The skill's own merchant commands, against this server.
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

    // ── finish job 1 using the merchant's receipt hash; run job 2 to a refund ──
    await write(vault, 'recordExpense', [job1, u('0.25'), redeemed.body.receiptHash], operator);
    await write(vault, 'submitDelivery', [job1, `0x${'cd'.repeat(32)}`], operator);
    const settle = await write(vault, 'acceptDelivery', [job1], customer);

    const job2 = await jobIdOf(salt(2));
    await write(vault, 'createJob', [salt(2), customer, operator, u('3'), u('3'), terms, deadline], operator);
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'fund', [job2], customer);
    await write(pool, 'requestAdvance', [job2], operator);
    const refund = await write(vault, 'refund', [job2], operator);

    // A wallet with no Agent ID tries and fails: it must not be counted anywhere.
    await assert.rejects(write(vault, 'createJob', [salt(9), customer, stranger, u('3'), u('3'), terms, deadline], stranger));

    // ── API ──
    await built.indexer.sync();
    const stats = await get('/api/stats');
    assert.equal(stats.status, 200);
    assert.equal(stats.body.jobs.total, 2);
    assert.equal(stats.body.jobs.byStatus.Accepted, 1);
    assert.equal(stats.body.jobs.byStatus.Refunded, 1);
    assert.equal(stats.body.advances.issued, 2);
    assert.equal(stats.body.advances.repaid, 1);
    assert.equal(stats.body.advances.writtenOff, 1);
    assert.equal(stats.body.advances.principalRepaid.usdt, '1.50');
    assert.equal(stats.body.advances.feesPaid.usdt, '0.03');
    assert.equal(stats.body.advances.principalWrittenOff.usdt, '1.65');
    assert.equal(stats.body.settledVolume.usdt, '3.00');
    assert.equal(stats.body.holdersInteracted, 2);
    ok('stats: job counts, advances, repaid and written-off totals');

    const jobs = await get('/api/jobs');
    assert.equal(jobs.body.total, 2);
    assert.equal(jobs.body.jobs[0].jobId, job2); // newest first
    assert.equal(jobs.body.jobs[0].operator.agentId, 'alice.ai');
    assert.equal(jobs.body.jobs[0].customer.agentId, 'carol.ai');
    assert.equal((await get('/api/jobs?status=open')).body.total, 0);
    assert.equal((await get('/api/jobs?status=accepted')).body.total, 1);
    assert.equal((await get(`/api/jobs?party=${customer}`)).body.total, 2);
    assert.equal((await get(`/api/jobs?party=${stranger}`)).body.total, 0);
    assert.equal((await get('/api/jobs?status=bogus')).status, 400);
    assert.equal((await get('/api/jobs?party=carol.ai')).status, 400);
    ok('jobs: listing, filters by status and by address, names refused');

    const d1 = (await get(`/api/jobs/${job1}`)).body;
    assert.equal(d1.status, 'Accepted');
    assert.equal(d1.price.usdt, '3.00');
    assert.equal(d1.expensesRecorded.usdt, '0.25');
    assert.equal(d1.advance.status, 'Repaid');
    assert.equal(d1.settlement.acceptedByCustomer, true);
    assert.equal(d1.settlement.creditEarned, true);
    assert.deepEqual(d1.creditChange, { beforeBps: 5000, afterBps: 5500 });
    const firstFeatured = await get('/api/jobs/featured');
    assert.equal(firstFeatured.status, 200);
    assert.equal(firstFeatured.body.job.jobId, job1);
    assert.deepEqual(firstFeatured.body.job.receipt, d1.receipt);
    assert.deepEqual(
      d1.timeline.map((e) => e.event),
      ['JobCreated', 'JobIdentityBound', 'JobFunded', 'AdvanceIssued', 'WorkStarted', 'ExpenseRecorded', 'DeliverySubmitted',
        'AdvanceRepaid', 'CreditRepaymentRecorded', 'RateChanged', 'JobSettled', 'SettlementRecorded'].filter((n) => n !== 'RateChanged'),
    );
    assert.equal(d1.receipt.kind, 'settlement');
    assert.equal(d1.receipt.tx, settle.transactionHash);
    assert.equal(d1.receipt.txUrl, `https://explorer.example/tx/${settle.transactionHash}`);
    assert.deepEqual(
      d1.receipt.transfers.map((t) => [t.fromLabel, t.toLabel, t.amount.usdt]),
      [['JobVault', 'FloatPool', '1.53'], ['JobVault', 'Operator', '1.47']],
    );
    assert.equal(d1.receipt.poolPaidFirst, true);
    ok('job detail: timeline in order, settlement receipt shows the pool paid before the operator');

    const d2 = (await get(`/api/jobs/${job2}`)).body;
    assert.equal(d2.status, 'Refunded');
    assert.equal(d2.advance.status, 'WrittenOff');
    assert.equal(d2.creditChange, null);
    assert.equal(d2.receipt.kind, 'refund');
    assert.equal(d2.receipt.tx, refund.transactionHash);
    assert.deepEqual(d2.receipt.transfers.map((t) => [t.fromLabel, t.toLabel, t.amount.usdt]), [['JobVault', 'Customer', '3.00']]);
    assert.equal((await get(`/api/jobs/0x${'11'.repeat(32)}`)).status, 404);
    assert.equal((await get('/api/jobs/nonsense')).status, 400);
    ok('refunded job: customer repaid in full, advance written off');

    const credit = (await get(`/api/credit/${operator}`)).body;
    assert.equal(credit.hasAgentId, true);
    assert.equal(credit.agentId, 'alice.ai');
    assert.equal(credit.rateBps, 4000); // 50 + 5 − 15
    assert.equal(credit.creditedRepayments, 1);
    assert.equal(credit.writeOffs, 1);
    assert.equal(credit.lostPrincipal.usdt, '1.65');
    assert.equal(credit.limit.usdt, '2.30');
    assert.deepEqual(credit.rateHistory.map((h) => h.rateBps), [5000, 5500, 4000]);
    assert.equal(credit.rateHistory[1].jobId, job1);
    assert.equal(credit.rateHistory[2].jobId, job2);
    assert.equal(credit.jobsAsOperator.length, 2);
    const custCredit = (await get(`/api/credit/${customer}`)).body;
    assert.equal(custCredit.advanceEligibleAsCustomer, true);
    assert.equal(custCredit.writeOffsAsCustomer, 1);
    assert.equal(custCredit.jobsAsCustomer.length, 2);
    assert.equal((await get(`/api/credit/${stranger}`)).body.hasAgentId, false);
    assert.equal((await get('/api/credit/alice.ai')).status, 400);
    ok('credit: rate, limit, losses and the rate history with the job behind each change');

    // alice: 40% rate, 2.30 limit, 1.65 lost for good, nothing out: 0.65 headroom.
    const quote = (await get(`/api/quote?operator=${operator}&customer=${customer}&price=3`)).body;
    assert.equal(quote.blocked, null);
    assert.equal(quote.steps.rate.usdt, '1.20');
    assert.equal(quote.limitedBy, 'headroom');
    assert.equal(quote.principal.usdt, '0.65');
    assert.equal(quote.fee.exact, '0.013');
    assert.equal(quote.atSettlement.operatorNet.exact, '2.337');
    assert.equal((await get(`/api/quote?operator=${stranger}&price=3`)).body.blocked.code, 'no_agent_id');
    assert.equal((await get(`/api/quote?operator=${operator}&customer=${operator}&price=3`)).body.blocked.code, 'same_agent_id');
    assert.equal((await get(`/api/quote?operator=${operator}&price=9`)).body.blocked.code, 'price_out_of_range');
    assert.equal((await get(`/api/quote?operator=${operator}&price=abc`)).status, 400);
    ok('quote: the advance a new job would draw, the rule that sets it, and why there would be none');

    const p = (await get('/api/pool')).body;
    assert.equal(p.safe.address, admin);
    assert.equal(p.safe.sameAdminOnBoth, true);
    assert.equal(p.floatPool.caps.maxAdvance.usdt, '2.00');
    assert.equal(p.floatPool.hardCeilings.maxTotalExposure.usdt, '100.00');
    assert.equal(p.floatPool.lifetimeWrittenOff.usdt, '1.65');
    assert.equal(p.floatPool.outstanding.usdt, '0.00');
    assert.equal(p.jobVault.jobPrice.max.usdt, '5.00');
    assert.deepEqual(
      [p.floatPool.perId.starterLimit.usdt, p.floatPool.perId.limitStep.usdt, p.floatPool.perId.maxLimit.usdt],
      ['1.80', '0.50', '10.00'],
    );
    assert.deepEqual(
      [p.floatPool.perId.minAdvance.usdt, p.floatPool.perId.minCreditPrincipal.usdt, p.floatPool.perId.pairCreditCap],
      ['0.10', '1.00', 1],
    );
    const { startingRateBps, stepBps, penaltyBps, floorBps, capBps, feeBps } = p.floatPool.perId;
    assert.deepEqual([startingRateBps, stepBps, penaltyBps, floorBps, capBps, feeBps], [5000, 500, 1500, 3000, 8500, 200]);
    assert.equal(p.jobVault.paused, false);
    assert.deepEqual(p.advanceEligibleCustomers.map((c) => [c.address, c.agentId]), [[customer, 'carol.ai']]);
    ok('pool: caps, hard ceilings, credit rules, losses, admin and eligible customers');

    // The history replays the pool's events; its last point must agree with what the contract reports now.
    const history = (await get('/api/pool/history')).body;
    const count = (name) => history.points.filter((point) => point.event === name).length;
    assert.ok(count('Deposited') >= 1);
    assert.equal(count('AdvanceIssued'), 2);
    assert.equal(count('AdvanceRepaid'), 1);
    assert.equal(count('AdvanceWrittenOff'), 1);
    assert.ok(history.points.every((point, i, all) => i === 0 || point.block >= all[i - 1].block));
    const writeOff = history.points.find((point) => point.event === 'AdvanceWrittenOff');
    assert.equal(writeOff.jobId, job2);
    assert.equal(writeOff.amount.usdt, '1.65');
    const latest = history.points.at(-1);
    assert.equal(latest.outstanding.usdt, p.floatPool.outstanding.usdt);
    assert.equal(latest.writtenOff.usdt, p.floatPool.lifetimeWrittenOff.usdt);
    assert.equal(latest.capital.usdt, p.floatPool.capital.usdt);
    ok('pool history: every money event in order, ending on the totals the contract reports');

    const gate = (await get('/api/gate')).body;
    assert.equal(gate.chainId, 31337);
    assert.equal(gate.count, 2);
    assert.deepEqual(gate.holders.map((h) => h.address).sort(), [operator, customer].sort());
    assert.equal(gate.sendersWithoutAgentId, 1); // the admin's own configuration calls
    assert.equal(gate.reached, false);
    assert.ok(!gate.holders.some((h) => h.address === stranger));
    assert.equal(gate.holderLookupUnavailable, 0);
    ok('gate: counts the two Agent ID holders, not the admin and not the failed non-holder');

    // Each holder carries its first counted transaction, so the count can be checked on the
    // explorer alone: From is the holder, To is the contract named, in the block given.
    assert.deepEqual(gate.holders.map((h) => h.address), [operator, customer]); // in order of first call
    assert.deepEqual(gate.holders.map((h) => h.firstTx), [operatorFirst.transactionHash, customerFirst.transactionHash]);
    assert.deepEqual(gate.holders.map((h) => h.transactions), [8, 3]);
    for (const h of gate.holders) {
      const tx = await pub.getTransaction({ hash: h.firstTx });
      assert.equal(getAddress(tx.from), h.address);
      assert.equal(h.firstTxContract, 'JobVault');
      assert.equal(getAddress(tx.to), vault.address);
      assert.equal(Number(tx.blockNumber), h.firstBlock);
      assert.equal(h.firstTxUrl, `https://explorer.example/tx/${h.firstTx}`);
      assert.ok(h.agentIdCheckedAt);
    }
    assert.match(gate.method, /From of the outer transaction/);
    ok('gate: each holder carries its first transaction, block and explorer link, matching the chain');

    // The registry is down and nothing was read before for two senders: the admin (no Agent ID)
    // and the customer (a holder). Neither is called a sender without an Agent ID; both are
    // reported apart, nothing is stored for them, and the next count asks the registry again.
    const unread = [admin.toLowerCase(), customer.toLowerCase()];
    built.db.run('DELETE FROM holders WHERE address IN (?, ?)', ...unread);
    await write(registry, 'setBroken', [true], admin);
    const down = (await get('/api/gate')).body;
    assert.deepEqual(down.holders.map((h) => h.address), [operator]); // read before, so still known
    assert.equal(down.count, 1);
    assert.equal(down.sendersWithoutAgentId, 0);
    assert.equal(down.holderLookupUnavailable, 2);
    assert.equal(built.db.get('SELECT COUNT(*) AS n FROM holders WHERE address IN (?, ?)', ...unread).n, 0);
    await write(registry, 'setBroken', [false], admin);
    const back = (await get('/api/gate')).body;
    assert.equal(back.count, 2);
    assert.equal(back.sendersWithoutAgentId, 1);
    assert.equal(back.holderLookupUnavailable, 0);
    ok('gate: an Agent ID lookup that fails with no earlier answer is reported apart, never as "without Agent ID", and retried');

    // ── the skill lists jobs through the API when config.apiUrl is set ──
    const apiConfig = join(dir, 'config-api.json');
    writeFileSync(apiConfig, JSON.stringify({ ...fileConfig, apiUrl: BASE }));
    const viaApi = (...args) => skillCli(apiConfig, args);
    const listed = await viaApi('jobs', '--mine', operator);
    assert.equal(listed.source, 'api');
    assert.equal(listed.total, 2);
    assert.deepEqual(listed.jobs.map((j) => j.status), ['Refunded', 'Accepted']);
    assert.equal((await viaApi('jobs', '--open')).total, 0);
    assert.equal((await viaApi('jobs', '--customer', customer, '--status', 'accepted')).total, 1);
    assert.equal((await viaApi('jobs', '--operator', customer)).total, 0);
    ok('skill CLI: jobs come from the API when apiUrl is configured');

    // A new operator draws two advances at 50%. Its second job is written off before the first
    // settles, so the first settlement takes the rate from 35% to 40%, even though it drew at 50%.
    await write(registry, 'setHandle', [stranger, 'bob'], admin);
    async function fundedAdvance(seq, budget) {
      const id = await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [stranger, salt(seq)] });
      await write(vault, 'createJob', [salt(seq), customer, stranger, u('2'), u(budget), terms, deadline], stranger);
      await write(usdt, 'approve', [vault.address, u('2')], customer);
      await write(vault, 'fund', [id], customer);
      await write(pool, 'requestAdvance', [id], stranger);
      return id;
    }
    async function accept(id) {
      await write(vault, 'startWork', [id], stranger);
      await write(vault, 'submitDelivery', [id, terms], stranger);
      await write(vault, 'acceptDelivery', [id], customer);
    }
    const concurrent = await fundedAdvance(3, '1');
    const lost = await fundedAdvance(4, '0.5');
    await write(vault, 'refund', [lost], stranger);
    await accept(concurrent);
    const repeat = await fundedAdvance(5, '1');
    await accept(repeat);
    await built.indexer.sync();
    const latestCredited = (await get('/api/jobs/featured')).body.job;
    assert.equal(latestCredited.jobId, concurrent);
    assert.equal(latestCredited.advance.rateBps, 5000);
    assert.deepEqual(latestCredited.creditChange, { beforeBps: 3500, afterBps: 4000 });
    const lastRepaid = (await get(`/api/jobs/${repeat}`)).body;
    assert.equal(lastRepaid.settlement.creditEarned, false);
    assert.equal(lastRepaid.creditChange, null);
    ok('featured receipt prefers a credited settlement and shows the rate change at acceptance');

    // ── posted jobs: the customer posts and escrows in one step, another holder claims ──
    await write(registry, 'setHandle', [claimer, 'erin'], admin);
    const postedIdOf = (seq) => pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'derivePostedJobId', args: [customer, salt(seq)] });
    await write(usdt, 'mint', [customer, u('5')], admin);
    const claimed = await postedIdOf(20);
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(20), u('3'), u('1'), terms, deadline], customer);
    const withdrawn = await postedIdOf(21);
    await write(usdt, 'approve', [vault.address, u('2')], customer);
    await write(vault, 'postJob', [salt(21), u('2'), u('2'), terms, deadline], customer);
    await built.indexer.sync();
    const queue = (await get('/api/jobs?status=posted')).body;
    assert.equal(queue.total, 2);
    const waiting = queue.jobs.find((j) => j.jobId === claimed);
    assert.equal(waiting.status, 'Posted');
    assert.equal(waiting.posted, true);
    assert.equal(waiting.operator, null);
    assert.equal(waiting.customer.agentId, 'carol.ai');
    assert.equal(waiting.claimable, true);
    assert.equal(waiting.advanceEligibleCustomer, true);
    assert.deepEqual([waiting.price.usdt, waiting.budget.usdt], ['3.00', '1.00']);
    assert.equal((await get('/api/jobs?status=open')).body.total, 2); // live work includes posted jobs
    assert.equal((await get('/api/stats')).body.jobs.byStatus.Posted, 2);

    const claimTx = await write(vault, 'claimJob', [claimed, terms], claimer);
    await write(pool, 'requestAdvance', [claimed], claimer);
    await write(vault, 'startWork', [claimed], claimer);
    await write(vault, 'submitDelivery', [claimed, terms], claimer);
    await write(vault, 'acceptDelivery', [claimed], customer);
    await write(vault, 'cancelPosted', [withdrawn], customer);
    await built.indexer.sync();

    const dp = (await get(`/api/jobs/${claimed}`)).body;
    assert.equal(dp.status, 'Accepted');
    assert.equal(dp.posted, true);
    assert.equal(dp.operator.agentId, 'erin.ai');
    assert.equal(dp.claimedTx, claimTx.transactionHash);
    assert.deepEqual(dp.timeline.map((e) => e.event).slice(0, 5), ['JobPosted', 'JobClaimed', 'JobIdentityBound', 'JobFunded', 'AdvanceIssued']);
    // erin is new: 50% of 3.00 is 1.50, the 1.00 budget binds. Pool gets 1.02 first, erin 1.98.
    assert.deepEqual(
      dp.receipt.transfers.map((t) => [t.fromLabel, t.toLabel, t.amount.usdt]),
      [['JobVault', 'FloatPool', '1.02'], ['JobVault', 'Operator', '1.98']],
    );
    assert.equal(dp.receipt.poolPaidFirst, true);
    assert.deepEqual(dp.creditChange, { beforeBps: 5000, afterBps: 5500 });
    const dw = (await get(`/api/jobs/${withdrawn}`)).body;
    assert.equal(dw.status, 'Cancelled');
    assert.equal(dw.operator, null);
    assert.equal((await get('/api/jobs?status=posted')).body.total, 0);
    const postedGate = (await get('/api/gate')).body;
    assert.ok(postedGate.holders.some((h) => h.address === claimer));
    ok('posted jobs: queue, claim by another holder, pool paid first, credit moves, withdrawal');

    // ── field reports: the brief and the delivered work, published by the hash on chain ──
    const briefFile = join(dir, 'brief.json');
    const made = await viaApi('terms', '--out', briefFile, '--title', 'Which jobs settled with the pool paid first?', '--deliverable', 'A table of settled jobs and the order of their USDT transfers',
      '--criteria', 'every settled job listed|transfer order taken from the receipts', '--posted', '--customer', customer, '--price', '3', '--budget', '1');
    const briefHash = made.termsHash;
    const reportBody = '# Settled jobs\n\nThree jobs settled. In each one the pool was paid first.\n\n| Job | Pool | Operator |\n|---|---|---|\n| 1 | 1.53 | 1.47 |\n';
    const reportFile = join(dir, 'report.md');
    writeFileSync(reportFile, reportBody);
    const reportHash = keccak256(toBytes(reportBody));

    // Nothing is accepted before a job carries the hash, and nothing unrelated ever.
    const tooEarly = await viaApi('publish', '--file', briefFile);
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.error, 'not_on_chain');
    const junk = await fetch(`${BASE}/api/documents`, { method: 'POST', body: 'hello' });
    assert.equal(junk.status, 404);
    const huge = await fetch(`${BASE}/api/documents`, { method: 'POST', body: new Uint8Array(300 * 1024) });
    assert.equal(huge.status, 413);

    await write(usdt, 'mint', [customer, u('3')], admin);
    const reportJob = await postedIdOf(22);
    await write(usdt, 'approve', [vault.address, u('3')], customer);
    await write(vault, 'postJob', [salt(22), u('3'), u('1'), briefHash, deadline], customer);
    const published = await viaApi('publish', '--file', briefFile);
    assert.equal(published.ok, true);
    assert.equal(published.kind, 'terms');
    assert.deepEqual(published.jobs, [reportJob]);
    assert.equal((await viaApi('publish', '--file', briefFile)).alreadyPublished, true);

    // The served bytes are exactly the file, as inert text.
    const served = await fetch(`${BASE}/api/documents/${briefHash}`);
    assert.equal(served.headers.get('x-content-type-options'), 'nosniff');
    assert.match(served.headers.get('content-security-policy'), /sandbox/);
    assert.equal(keccak256(new Uint8Array(await served.arrayBuffer())), briefHash);
    assert.equal((await get(`/api/documents/0x${'12'.repeat(32)}`)).status, 404);

    // An operator reads the brief from the board, checked against the chain, and claims with it.
    const board = (await get('/api/jobs?status=posted')).body.jobs;
    assert.equal(board.find((j) => j.jobId === reportJob).title, 'Which jobs settled with the pool paid first?');
    const fetchedBrief = join(dir, 'fetched-brief.json');
    const brief = await viaApi('brief', '--job', reportJob, '--out', fetchedBrief);
    assert.equal(brief.ok, true);
    assert.equal(brief.hashChecked, true);
    assert.equal(brief.terms.title, 'Which jobs settled with the pool paid first?');
    assert.equal(readFileSync(fetchedBrief, 'utf8'), readFileSync(briefFile, 'utf8'));
    const claimData = await viaApi('calldata', 'claimJob', '--job', reportJob, '--terms-file', fetchedBrief, '--from', claimer);
    assert.equal(claimData.simulation.ok, true);
    await write(vault, 'claimJob', [reportJob, briefHash], claimer);
    await write(vault, 'startWork', [reportJob], claimer);
    assert.equal((await viaApi('report', '--job', reportJob)).error, 'not_delivered');
    await write(vault, 'submitDelivery', [reportJob, reportHash], claimer);
    assert.equal((await viaApi('report', '--job', reportJob)).error, 'not_published');
    const delivered = await viaApi('publish', '--file', reportFile);
    assert.equal(delivered.kind, 'delivery');
    const fetchedReport = join(dir, 'fetched-report.md');
    const report = await viaApi('report', '--job', reportJob, '--out', fetchedReport);
    assert.equal(report.hashChecked, true);
    assert.equal(readFileSync(fetchedReport, 'utf8'), reportBody);
    await write(vault, 'acceptDelivery', [reportJob], customer);
    await built.indexer.sync();

    const rd = (await get(`/api/jobs/${reportJob}`)).body;
    assert.equal(rd.documents.brief.title, 'Which jobs settled with the pool paid first?');
    assert.deepEqual(rd.documents.brief.acceptanceCriteria, ['every settled job listed', 'transfer order taken from the receipts']);
    assert.equal(rd.documents.terms.hash, briefHash);
    assert.equal(rd.documents.delivery.hash, reportHash);
    const reports = (await get('/api/reports')).body;
    assert.equal(reports.total, 1);
    assert.equal(reports.reports[0].jobId, reportJob);
    assert.equal(reports.reports[0].status, 'Accepted');
    assert.equal(reports.reports[0].brief.title, 'Which jobs settled with the pool paid first?');
    assert.equal(reports.reports[0].excerpt, 'Three jobs settled. In each one the pool was paid first.');
    ok('field reports: brief and report published only when a job carries their hash, served as checked bytes, listed with the job');

    // ── before deployment: merchant works, API says so ──
    const bareConfig = join(dir, 'bare.json');
    writeFileSync(bareConfig, JSON.stringify({ ...fileConfig, jobVault: '0x0000000000000000000000000000000000000000', floatPool: '0x0000000000000000000000000000000000000000' }));
    const bare = createApp(loadConfig({ configPath: bareConfig, dbPath: ':memory:', catalogPath: join(dir, 'catalog.json') }));
    const bareStats = await bare.app.request('/api/stats');
    assert.equal(bareStats.status, 503);
    assert.equal((await bareStats.json()).error, 'not_deployed');
    assert.equal((await bare.app.request('/catalog')).status, 200);
    assert.equal((await (await bare.app.request('/health')).json()).contractsDeployed, false);
    ok('before deployment: merchant routes work, API routes answer "not deployed"');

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
