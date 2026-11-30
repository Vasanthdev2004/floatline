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
import { readFileSync, writeFileSync, mkdtempSync, existsSync, mkdirSync } from 'node:fs';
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
    const [admin, operator, customer, nobody, merchant, claimer] = await wallet.getAddresses();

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

    // Every call is a fresh process, so each `resume` below is what an agent sees after a restart.
    const cliWith = (env, ...args) => {
      let stdout;
      const base = { ...process.env, FLOATLINE_CONFIG: configPath };
      delete base.FLOATLINE_STATE;
      try {
        stdout = execFileSync(process.execPath, [CLI, ...args], { env: { ...base, ...env }, encoding: 'utf8' });
      } catch (e) {
        stdout = e.stdout;
      }
      return JSON.parse(stdout);
    };
    const cli = (...args) => cliWith({}, ...args);
    // Default state file: .floatline/jobs.json next to config.json.
    const statePath = join(dir, '.floatline', 'jobs.json');
    const savedJobs = () => JSON.parse(readFileSync(statePath, 'utf8')).jobs;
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
    assert.equal(denied.state.saved, false);
    assert.equal(existsSync(statePath), false);
    ok('createJob from a wallet with no Agent ID simulates to AgentIdRequired, with a plain hint, and is not saved');

    assert.equal(cli('calldata', 'createJob', '--operator', operator, '--customer', 'carol.ai', '--price', '3', '--terms-file', termsPath).ok, false);
    ok('a .ai name is refused where an address is required');

    // ── local job state: the salt is saved before anything is sent ──
    const firstBuild = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--from', operator);
    assert.equal(firstBuild.simulation.ok, true);
    assert.equal(firstBuild.state.saved, true);
    assert.equal(resolve(firstBuild.state.file), resolve(statePath));
    let saved = savedJobs();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].jobId, firstBuild.jobId);
    assert.equal(saved[0].salt, firstBuild.salt);
    assert.equal(saved[0].kind, 'created');
    assert.equal(saved[0].role, 'operator');
    assert.equal(saved[0].termsFile, resolve(termsPath));
    assert.equal(saved[0].termsHash, terms.termsHash);
    assert.equal(saved[0].price, '3');
    assert.equal(saved[0].chainId, 31337);
    assert.equal(saved[0].jobVault, vault.address);
    ok('createJob calldata built with --from saves job ID, salt, terms file and hash locally');

    // A restart before sending: building the same job again keeps the salt and the job ID.
    const create = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--from', operator);
    assert.equal(create.salt, firstBuild.salt);
    assert.equal(create.jobId, firstBuild.jobId);
    assert.equal(create.saltReused, true);
    assert.equal(create.state.updated, true);
    assert.equal(savedJobs().length, 1);
    ok('building the same createJob again reuses the unsent salt and does not add a second entry');

    let resumed = cli('resume', '--job', create.jobId);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.onChain, false);
    assert.equal(resumed.status, 'NotOnChain');
    assert.equal(resumed.salt, create.salt);
    assert.equal(resumed.termsFile, resolve(termsPath));
    assert.equal(resumed.termsFileCheck, 'ok');
    assert.equal(resumed.nextStep.action, 'createJob');
    assert.ok(resumed.rebuild.includes(`--salt ${create.salt}`));
    ok('resume before the createJob is sent: not on chain, with the saved salt, terms file and rebuild command');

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

    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.onChain, true);
    assert.equal(resumed.status, 'Created');
    assert.equal(getAddress(resumed.address), getAddress(operator));
    assert.equal(resumed.role, 'operator');
    assert.equal(resumed.nextStep.action, null);
    assert.ok(resumed.nextStep.text.includes('fund'));
    assert.deepEqual(resumed.disagreements, []);
    assert.deepEqual(resumed.nextSteps, job.nextSteps);
    assert.equal(resumed.saved.salt, create.salt);
    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, 'approve');
    assert.ok(resumed.nextStep.command.includes(`calldata approve --job ${jobId} --from ${customer}`));
    ok('resume at Created: the operator waits for funding; the customer approves first');

    // ── approve exactly the price, fund ──
    const approve = cli('calldata', 'approve', '--job', jobId, '--from', customer);
    assert.equal(approve.to, usdt.address);
    await send(approve, customer);
    const erc20 = parseAbi(['function allowance(address,address) view returns (uint256)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), u('3'));
    assert.equal(cli('resume', '--job', jobId, '--address', customer).nextStep.action, 'fund');
    await send(cli('calldata', 'fund', '--job', jobId, '--from', customer), customer);
    assert.equal(cli('job', '--job', jobId).status, 'Funded');
    ok('approve is for exactly the job price; resume then says fund; fund escrows it');

    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.status, 'Funded');
    assert.equal(resumed.role, 'operator');
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.equal(resumed.nextStep.option.action, 'requestAdvance');
    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, null);
    assert.equal(cli('resume', '--job', jobId, '--address', nobody).role, 'none');
    ok('resume at Funded: the operator starts work (advance optional, before that); the customer waits');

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

    assert.equal(cli('resume', '--job', jobId).nextStep.option, undefined); // the advance is drawn
    await send(cli('calldata', 'startWork', '--job', jobId, '--from', operator), operator);

    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.status, 'InProgress');
    assert.equal(resumed.nextStep.action, 'submitDelivery');
    assert.equal(cli('resume', '--job', jobId, '--address', customer).nextStep.action, null);
    ok('resume at InProgress: the operator does the work and delivers; the customer waits');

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

    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.status, 'Delivered');
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, 'acceptDelivery');
    assert.equal(resumed.nextStep.option.action, 'dispute');
    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.role, 'operator');
    assert.equal(resumed.nextStep.action, null); // the review period is still open
    ok('resume at Delivered: the customer accepts or disputes; the operator waits for the review period');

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

    // ── posted jobs: the customer posts and escrows, another holder claims ──
    await write(registry, 'setHandle', [claimer, 'erin'], admin);
    const postedTerms = join(dir, 'posted-terms.json');
    const pt = cli('terms', '--out', postedTerms, '--title', 'Setup check', '--deliverable', 'A transcript of a clean install',
      '--criteria', 'every step run|first failing step named', '--posted', '--customer', customer, '--price', '3', '--budget', '1');
    assert.equal(pt.terms.operator, 'any Agent ID holder who claims this posted job');

    const approvePost = cli('calldata', 'approve', '--amount', '3');
    assert.equal(approvePost.summary.amount.usdt, '3.00');
    await send(approvePost, customer);
    const post = cli('calldata', 'postJob', '--from', customer, '--price', '3', '--budget', '1', '--terms-file', postedTerms, '--deadline-hours', '48');
    assert.equal(post.simulation.ok, true);
    assert.equal(post.jobId, cli('job-id', '--posted', '--customer', customer, '--salt', post.salt).jobId);
    await send(post, customer);
    const postedId = post.jobId;

    const waiting = cli('job', '--job', postedId);
    assert.equal(waiting.status, 'Posted');
    assert.equal(waiting.operator, null);
    assert.equal(waiting.operatorAgentId, null);
    assert.ok(waiting.nextSteps[0].includes('claim'));
    const queue = cli('jobs', '--posted');
    assert.equal(queue.total, 1);
    assert.equal(queue.jobs[0].jobId, postedId);
    ok('postJob: exact approval, predicted ID, the job waits in the posted queue with no operator');

    assert.equal(post.state.saved, true);
    const savedPost = savedJobs().find((e) => e.jobId === postedId);
    assert.equal(savedPost.kind, 'posted');
    assert.equal(savedPost.role, 'customer');
    assert.equal(savedPost.salt, post.salt);
    assert.equal(savedPost.operator, null);
    resumed = cli('resume', '--job', postedId);
    assert.equal(resumed.status, 'Posted');
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, null);
    assert.equal(resumed.nextStep.option.action, 'cancelPosted');
    assert.deepEqual(resumed.disagreements, []);
    const claimStep = cli('resume', '--job', postedId, '--address', claimer);
    assert.equal(claimStep.role, 'none');
    assert.equal(claimStep.nextStep.action, 'claimJob');
    ok('posted job: saved with its salt; resume says the customer waits (may withdraw) and another holder may claim');

    // Claiming is refused unless the terms the agent checked match the posted job.
    const wrongTerms = cli('calldata', 'claimJob', '--job', postedId, '--terms-hash', `0x${'99'.repeat(32)}`, '--from', claimer);
    assert.equal(wrongTerms.ok, false);
    assert.ok(wrongTerms.error.includes('does not match'));
    const noId = cli('calldata', 'claimJob', '--job', postedId, '--terms-file', postedTerms, '--from', nobody);
    assert.equal(noId.simulation.ok, false);
    assert.equal(noId.simulation.error, 'AgentIdRequired');
    const ownJob = cli('calldata', 'claimJob', '--job', postedId, '--terms-file', postedTerms, '--from', customer);
    assert.equal(ownJob.simulation.error, 'SameAgentId');
    const claim = cli('calldata', 'claimJob', '--job', postedId, '--terms-file', postedTerms, '--from', claimer);
    assert.equal(claim.simulation.ok, true);
    assert.ok(claim.summary.advance.startsWith('possible'));
    await send(claim, claimer);
    const claimedJob = cli('job', '--job', postedId);
    assert.equal(claimedJob.status, 'Funded');
    assert.equal(getAddress(claimedJob.operator), getAddress(claimer));
    assert.equal(cli('calldata', 'claimJob', '--job', postedId, '--terms-file', postedTerms, '--from', operator).ok, false);
    ok('claimJob: wrong terms, no Agent ID and own job refused; the claim binds the operator and funds the job');

    resumed = cli('resume', '--job', postedId, '--address', claimer);
    assert.equal(resumed.status, 'Funded');
    assert.equal(resumed.role, 'operator');
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.deepEqual(resumed.disagreements, []); // a claimed posted job is still the saved posted job
    resumed = cli('resume', '--job', postedId);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, null);
    ok('posted job after the claim: resume gives the claimer startWork and the customer nothing to send');

    // erin is new: 50% of 3.00 is 1.50, the 1.00 budget binds.
    assert.equal(cli('quote', '--job', postedId).principal.usdt, '1.00');
    await send(cli('calldata', 'requestAdvance', '--job', postedId), claimer);

    // One live claim per Agent ID; the customer withdraws a second posted job nobody took.
    await send(cli('calldata', 'approve', '--amount', '2'), customer);
    const second = cli('calldata', 'postJob', '--from', customer, '--price', '2', '--terms-file', postedTerms);
    await send(second, customer);
    const limited = cli('calldata', 'claimJob', '--job', second.jobId, '--terms-file', postedTerms, '--from', claimer);
    assert.equal(limited.simulation.error, 'ClaimLimit');
    const before = await pub.readContract({ address: usdt.address, abi: usdt.abi, functionName: 'balanceOf', args: [customer] });
    await send(cli('calldata', 'cancelPosted', '--job', second.jobId), customer);
    const after = await pub.readContract({ address: usdt.address, abi: usdt.abi, functionName: 'balanceOf', args: [customer] });
    assert.equal(after - before, u('2'));
    assert.equal(cli('job', '--job', second.jobId).status, 'Cancelled');

    await send(cli('calldata', 'startWork', '--job', postedId), claimer);
    const work = join(dir, 'posted-delivery.md');
    writeFileSync(work, '# Clean install transcript\n');
    await send(cli('calldata', 'submitDelivery', '--job', postedId, '--file', work), claimer);
    const accept = await send(cli('calldata', 'acceptDelivery', '--job', postedId), customer);
    const settled = cli('tx', '--hash', accept.transactionHash);
    assert.deepEqual(settled.usdtTransfersInOrder.map((t) => [t.from, t.to, t.amount]), [['JobVault', 'FloatPool', '1.02'], ['JobVault', claimer, '1.98']]);
    const mineClaimed = cli('jobs', '--mine', claimer);
    assert.deepEqual(mineClaimed.jobs.map((j) => j.status), ['Accepted']);
    ok('posted job: one live claim per Agent ID, withdrawal refunds the customer, settlement pays the pool 1.02 first');

    // ── resume after a restart: a job saved but never sent, the list, chain only, disagreements ──
    const unsent = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '2.5', '--budget', '0.5', '--terms-file', termsPath, '--deadline-hours', '12', '--from', operator);
    assert.equal(unsent.simulation.ok, true);
    assert.notEqual(unsent.saltReused, true);
    resumed = cli('resume', '--job', unsent.jobId);
    assert.equal(resumed.onChain, false);
    assert.equal(resumed.salt, unsent.salt);
    assert.equal(resumed.termsFile, resolve(termsPath));
    assert.equal(resumed.nextStep.role, 'operator');
    assert.equal(resumed.nextStep.action, 'createJob');
    assert.ok(resumed.rebuild.includes('--price 2.5 --budget 0.5') && resumed.rebuild.includes('--deadline-hours 12'));
    // The rebuild command really does rebuild the same job.
    const rebuilt = cli(...resumed.rebuild.replace(/^node scripts\/floatline\.mjs /, '').match(/"[^"]*"|\S+/g).map((a) => a.replace(/^"|"$/g, '')));
    assert.equal(rebuilt.jobId, unsent.jobId);
    assert.equal(rebuilt.simulation.ok, true);
    ok('a job saved but never sent: resume reports it not on chain, with its salt and a rebuild that gives the same job ID');

    const list = cli('resume');
    assert.equal(list.ok, true);
    assert.equal(list.total, 5); // job 1, job 2, two posted jobs, the unsent one
    assert.equal(list.notOnChain, 1);
    assert.equal(list.jobs[0].jobId, unsent.jobId); // not on chain is listed first
    assert.equal(new Set(list.jobs.map((r) => r.jobId)).size, 5);
    assert.deepEqual(list.jobs.filter((r) => r.onChain).map((r) => r.status).sort(), ['Accepted', 'Accepted', 'Cancelled', 'Refunded']);
    const forCustomer = cli('resume', '--address', customer);
    assert.equal(forCustomer.total, 4);
    assert.ok(!forCustomer.jobs.some((r) => r.jobId === unsent.jobId));
    ok('resume with no --job lists every saved job from the chain; --address keeps that party\'s jobs');

    const elsewhere = join(dir, 'other-state', 'jobs.json');
    const chainOnly = cliWith({ FLOATLINE_STATE: elsewhere }, 'resume', '--job', postedId, '--address', claimer);
    assert.equal(chainOnly.ok, true);
    assert.equal(chainOnly.saved, null);
    assert.equal(chainOnly.status, 'Accepted');
    assert.equal(chainOnly.role, 'operator');
    assert.equal(cliWith({ FLOATLINE_STATE: elsewhere }, 'resume').total, 0);
    assert.equal(cliWith({ FLOATLINE_STATE: elsewhere }, 'resume', '--job', `0x${'22'.repeat(32)}`).error, 'unknown_job');
    ok('resume --job works from the chain alone for a job with no saved entry; FLOATLINE_STATE moves the file');

    const tampered = JSON.parse(readFileSync(statePath, 'utf8'));
    tampered.jobs.find((e) => e.jobId === jobId).price = '9';
    mkdirSync(dirname(elsewhere), { recursive: true });
    writeFileSync(elsewhere, JSON.stringify(tampered));
    const disagree = cliWith({ FLOATLINE_STATE: elsewhere }, 'resume', '--job', jobId);
    assert.deepEqual(disagree.disagreements, [{ field: 'price', saved: '9', chain: '3' }]);
    assert.ok(disagree.disagreementNote.includes('chain is the source of truth'));
    assert.equal(disagree.job.price.usdt, '3.00');
    ok('when the saved file and the chain disagree, resume says so and uses the chain');

    // The state file holds only public values: no key, seed or secret of any kind.
    const raw = readFileSync(statePath, 'utf8');
    const allowedKeys = new Set(['jobId', 'kind', 'role', 'from', 'customer', 'operator', 'salt', 'termsFile', 'termsHash', 'price', 'budget', 'deadline', 'deadlineHours', 'chainId', 'jobVault', 'savedAt']);
    const entries = JSON.parse(raw).jobs;
    assert.equal(entries.length, 5);
    for (const e of entries) for (const k of Object.keys(e)) assert.ok(allowedKeys.has(k), `unexpected key ${k} in the state file`);
    assert.doesNotMatch(raw, /private|mnemonic|secret|seed|password|apiKey/i);
    assert.ok(!raw.includes('ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')); // anvil's first key
    const publicHashes = new Set(entries.flatMap((e) => [e.jobId, e.salt, e.termsHash]));
    for (const h of raw.match(/0x[0-9a-fA-F]{64}/g)) assert.ok(publicHashes.has(h.toLowerCase()), `unexpected 32-byte value ${h} in the state file`);
    ok('the state file holds only job IDs, salts, hashes, addresses, amounts and paths: nothing private');

    // A posted job built but never sent: resume rebuilds it, or asks for the approval first.
    const postedState = { FLOATLINE_STATE: join(dir, 'posted-state', 'jobs.json') };
    await send(cli('calldata', 'approve', '--amount', '2'), customer);
    const unsentPost = cliWith(postedState, 'calldata', 'postJob', '--from', customer, '--price', '2', '--terms-file', postedTerms);
    assert.equal(unsentPost.state.saved, true);
    resumed = cliWith(postedState, 'resume', '--job', unsentPost.jobId);
    assert.equal(resumed.onChain, false);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.salt, unsentPost.salt);
    assert.equal(resumed.nextStep.action, 'postJob');
    assert.ok(resumed.rebuild.includes('calldata postJob') && resumed.rebuild.includes(`--salt ${unsentPost.salt}`));
    await send(cli('calldata', 'approve', '--amount', '0'), customer);
    assert.equal(cliWith(postedState, 'resume', '--job', unsentPost.jobId).nextStep.action, 'approve');
    ok('a posted job never sent: resume gives the rebuild with the saved salt, or the exact approval first if it is gone');

    console.log(`\nall ${step} checks passed`);
  } finally {
    anvil.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
