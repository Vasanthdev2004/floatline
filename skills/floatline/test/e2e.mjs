// End-to-end test of the helper CLI against a local anvil chain running the real contracts.
//
// Every write in the job flow is built by `floatline.mjs calldata ...` and then sent as a plain
// transaction, which is what `baw contract-call execute` does on mainnet. This proves the
// calldata, the job ID derivation, the receipt hash and the read commands against the actual
// bytecode. It does not exercise `baw` itself.
//
// Needs: `forge build` run in ../../contracts, and anvil on PATH (or ANVIL=/path/to/anvil).
//   node test/e2e.mjs

import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createPublicClient, createWalletClient, http, parseAbi, parseUnits, keccak256, toBytes, getAddress } from 'viem';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(here, '..', 'scripts', 'floatline.mjs');
const OUT = resolve(here, '..', '..', '..', 'contracts', 'out');
const PORT = 8559;
const RPC = `http://127.0.0.1:${PORT}`;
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
  assert.equal(r.status, 'success', `tx ${hash} reverted`);
  return r;
}

async function deploy(name, args, from) {
  const { abi, bytecode } = artifact(name);
  const r = await mined(await wallet.deployContract({ abi, bytecode, args, account: from }));
  return { address: getAddress(r.contractAddress), abi };
}

const write = async (c, functionName, args, from) => mined(await wallet.writeContract({ address: c.address, abi: c.abi, functionName, args, account: from }));

let step = 0;
const ok = (msg) => console.log(`  ok ${++step}  ${msg}`);

async function main() {
  const anvil = spawn(findAnvil(), ['--port', String(PORT), '--silent'], { stdio: 'ignore' });
  try {
    await waitForRpc();
    const [admin, operator, customer, nobody, merchant] = await wallet.getAddresses();

    // ── deploy and configure, in the mainnet runbook order ──
    const usdt = await deploy('MockUSDT', [], admin);
    const registry = await deploy('MockRegistry', [], admin);
    const vault = await deploy('JobVault', [usdt.address, registry.address, admin], admin);
    const pool = await deploy('FloatPool', [usdt.address, registry.address, admin], admin);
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

    const dir = mkdtempSync(join(tmpdir(), 'floatline-e2e-'));
    const configPath = join(dir, 'config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        chainId: 31337,
        rpcUrls: [RPC],
        explorer: '',
        jobVault: vault.address,
        floatPool: pool.address,
        usdt: usdt.address,
        registry: registry.address,
        deploymentBlock: 0,
        logChunkSize: 5000,
        merchant: { address: merchant, baseUrl: '' },
      }),
    );

    const cli = (...args) => {
      let stdout;
      try {
        stdout = execFileSync(process.execPath, [CLI, ...args], { env: { ...process.env, FLOATLINE_CONFIG: configPath }, encoding: 'utf8' });
      } catch (e) {
        stdout = e.stdout;
      }
      return JSON.parse(stdout);
    };
    // What `baw contract-call execute` does: send exactly the calldata the CLI produced.
    const send = async (cd, from) => mined(await wallet.sendTransaction({ to: cd.to, data: cd.data, value: 0n, account: from }));

    // ── reads before anything happens ──
    const status = cli('status');
    assert.equal(status.acceptingNewJobs, true);
    assert.equal(status.floatPool.capital, '100.00');
    assert.equal(status.floatPool.maxAdvance, '2.00');
    ok('status reads caps and pool numbers');

    let credit = cli('credit', '--address', operator);
    assert.equal(credit.hasAgentId, true);
    assert.equal(credit.handle, 'alice.ai');
    assert.equal(credit.agentId, keccak256(toBytes('alice')));
    assert.equal(credit.advanceRate, '50.00%');
    assert.equal(credit.limit.usdt, '1.80');
    assert.equal(cli('credit', '--address', nobody).hasAgentId, false);
    ok('credit: new Agent ID starts at 50% and 1.80; non-holder is reported as such');

    // ── terms and createJob ──
    const termsPath = join(dir, 'terms.json');
    const terms = cli('terms', '--out', termsPath, '--title', 'Explainer', '--deliverable', '300-word explainer with sources',
      '--criteria', 'at least 300 words|at least 2 sources', '--operator', operator, '--customer', customer, '--price', '3', '--budget', '3');
    assert.equal(terms.termsHash, cli('hash-file', termsPath).hash);

    const denied = cli('calldata', 'createJob', '--operator', nobody, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--from', nobody);
    assert.equal(denied.simulation.ok, false);
    assert.equal(denied.simulation.error, 'AgentIdRequired');
    assert.ok(denied.simulation.hint.includes('Agent ID'));
    ok('createJob from a wallet with no Agent ID simulates to AgentIdRequired, with a plain hint');

    assert.equal(cli('calldata', 'createJob', '--operator', operator, '--customer', 'carol.ai', '--price', '3', '--terms-file', termsPath).ok, false);
    ok('a .ai name is refused where an address is required');

    const create = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--from', operator);
    assert.equal(create.simulation.ok, true);
    assert.equal(create.to, vault.address);
    assert.ok(create.bawPreview.startsWith(`baw contract-call preview --binanceChainId 31337 --from ${operator} --to ${vault.address} --value 0 --inputData 0x`));
    await send(create, operator);
    const jobId = create.jobId;
    const onChainId = await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [operator, create.salt] });
    assert.equal(jobId, onChainId);
    assert.equal(cli('job-id', '--operator', operator, '--salt', create.salt).jobId, jobId);
    let job = cli('job', '--job', jobId);
    assert.equal(job.status, 'Created');
    assert.equal(job.price.usdt, '3.00');
    assert.equal(job.termsHash, terms.termsHash);
    ok('createJob: predicted job ID matches the contract, terms hash recorded');

    // ── approve exactly the price, fund ──
    const approve = cli('calldata', 'approve', '--job', jobId, '--from', customer);
    assert.equal(approve.to, usdt.address);
    await send(approve, customer);
    const erc20 = parseAbi(['function allowance(address,address) view returns (uint256)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), u('3'));
    await send(cli('calldata', 'fund', '--job', jobId, '--from', customer), customer);
    assert.equal(cli('job', '--job', jobId).status, 'Funded');
    ok('approve is for exactly the job price; fund escrows it');

    // ── quote and advance ──
    const quote = cli('quote', '--job', jobId);
    assert.equal(quote.available, true);
    assert.equal(quote.principal.usdt, '1.50');
    assert.equal(quote.fee.usdt, '0.03');
    assert.equal(quote.operatorNetAtAcceptance.usdt, '1.47');
    const wrongCaller = cli('calldata', 'requestAdvance', '--job', jobId, '--from', customer);
    assert.equal(wrongCaller.simulation.error, 'NotTreasury');
    await send(cli('calldata', 'requestAdvance', '--job', jobId, '--from', operator), operator);
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'balanceOf', args: [operator] }), u('1.5'));
    assert.equal(cli('job', '--job', jobId).advance.status, 'Issued');
    ok('quote 1.50 + 0.03 fee; advance lands in the operator wallet');

    await send(cli('calldata', 'startWork', '--job', jobId, '--from', operator), operator);

    // ── pay the merchant with a plain transfer, record the expense ──
    const payTx = await mined(await wallet.writeContract({ address: usdt.address, abi: erc20, functionName: 'transfer', args: [merchant, u('0.25')], account: operator }));
    const receipt = cli('receipt', '--tx', payTx.transactionHash, '--payer', operator);
    assert.equal(receipt.amount.usdt, '0.25');
    assert.equal(receipt.alreadyRecorded, false);
    const record = cli('calldata', 'recordExpense', '--job', jobId, '--amount', '0.25', '--receipt-hash', receipt.receiptHash, '--from', operator);
    await send(record, operator);
    assert.equal(cli('receipt', '--tx', payTx.transactionHash, '--payer', operator).alreadyRecorded, true);
    assert.equal(cli('calldata', 'recordExpense', '--job', jobId, '--amount', '0.25', '--receipt-hash', receipt.receiptHash, '--from', operator).simulation.error, 'ReceiptAlreadyUsed');
    assert.equal(cli('job', '--job', jobId).expensesRecorded.usdt, '0.25');
    ok('merchant payment -> receipt hash -> recordExpense; the same receipt cannot be reused');

    // ── deliver and accept ──
    const deliverable = join(dir, 'deliverable.md');
    writeFileSync(deliverable, '# Explainer\n\nThree hundred words.\n');
    const deliver = cli('calldata', 'submitDelivery', '--job', jobId, '--file', deliverable, '--from', operator);
    await send(deliver, operator);
    job = cli('job', '--job', jobId);
    assert.equal(job.status, 'Delivered');
    assert.equal(job.deliveryHash, cli('hash-file', deliverable).hash);

    const settle = await send(cli('calldata', 'acceptDelivery', '--job', jobId, '--from', customer), customer);
    const tx = cli('tx', '--hash', settle.transactionHash);
    assert.equal(tx.state, 'confirmed');
    assert.deepEqual(
      tx.usdtTransfersInOrder.map((t) => [t.from, t.to, t.amount]),
      [
        ['JobVault', 'FloatPool', '1.53'],
        ['JobVault', operator, '1.47'],
      ],
    );
    assert.ok(tx.events.some((e) => e.event === 'CreditRepaymentRecorded' && e.args.credited === true));
    assert.ok(tx.events.some((e) => e.event === 'SettlementRecorded' && e.args.explicitCustomerAcceptance === true));
    ok('acceptDelivery: USDT moves vault -> pool 1.53 first, then vault -> operator 1.47');

    credit = cli('credit', '--address', operator);
    assert.equal(credit.advanceRate, '55.00%');
    assert.equal(credit.limit.usdt, '2.30');
    assert.equal(credit.creditedRepayments, 1);
    assert.equal(credit.settledJobs, 1);
    ok('credit after one accepted job: 55% and 2.30');

    // ── a second job, refunded with an open advance ──
    const create2 = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--from', operator);
    await send(create2, operator);
    await send(cli('calldata', 'approve', '--job', create2.jobId), customer);
    await send(cli('calldata', 'fund', '--job', create2.jobId), customer);
    assert.equal(cli('calldata', 'refund', '--job', create2.jobId).warning, undefined);
    await send(cli('calldata', 'requestAdvance', '--job', create2.jobId), operator);
    const refund = cli('calldata', 'refund', '--job', create2.jobId, '--from', operator);
    assert.ok(refund.warning.includes('written') || refund.warning.includes('writes the advance off'));
    await send(refund, operator);
    credit = cli('credit', '--address', operator);
    assert.equal(credit.advanceRate, '40.00%'); // 55 - 15
    assert.equal(credit.writeOffs, 1);
    assert.equal(credit.lostPrincipal.usdt, '1.65');
    ok('refund with an open advance carries a warning; the write-off shows on the Agent ID');

    // ── listings ──
    const mine = cli('jobs', '--mine', operator);
    assert.equal(mine.total, 2);
    assert.deepEqual(mine.jobs.map((j) => j.status).sort(), ['Accepted', 'Refunded']);
    assert.equal(cli('jobs', '--open').total, 0);
    assert.equal(cli('jobs', '--customer', nobody).total, 0);
    ok('jobs: lists by party and by open status');

    assert.equal(cli('job', '--job', `0x${'11'.repeat(32)}`).ok, false);
    assert.equal(cli('quote', '--job', jobId).available, false);
    ok('unknown job and unavailable quote are reported, not thrown');

    console.log(`\nall ${step} checks passed`);
  } finally {
    anvil.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
