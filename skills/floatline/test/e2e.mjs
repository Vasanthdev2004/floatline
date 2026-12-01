// End-to-end test of the helper CLI against a local anvil chain running the real contract.
//
// Every write in the job flow is built by `floatline.mjs calldata ...` and then sent as a plain
// transaction, which is what `baw contract-call execute` does on mainnet. This proves the
// calldata, the job ID derivation, the receipt hash, the negotiation (ask, decline, release) and
// the read commands against the actual bytecode. It does not exercise `baw` itself.
//
// Notes are read through a small stand-in for the Floatline API's GET /api/documents/<hash>
// (a child process serving files from a folder), so the hash check on notes is tested. Note
// publishing (POST /api/documents) needs the real backend, which this test does not run: only
// the helper's own refusal of an edited note is tested here.
//
// Needs: `forge build` run in ../../contracts, and anvil on PATH (or ANVIL=/path/to/anvil).
//   node test/e2e.mjs

import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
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

/// A stand-in for GET /api/documents/<hash>: serves the file named <hash> from `folder`, 404
/// otherwise. It runs in its own process because every CLI call below blocks this one.
function startDocServer(folder) {
  const script = join(folder, '..', 'doc-server.cjs');
  writeFileSync(
    script,
    `const http = require('http'); const fs = require('fs'); const path = require('path');
const dir = process.argv[2];
const srv = http.createServer((req, res) => {
  const m = req.url.match(/^\\/api\\/documents\\/(0x[0-9a-f]{64})$/);
  if (req.method === 'GET' && m && fs.existsSync(path.join(dir, m[1]))) {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    return res.end(fs.readFileSync(path.join(dir, m[1])));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{"ok":false,"error":"not_found"}');
});
srv.listen(0, '127.0.0.1', () => console.log(srv.address().port));`,
  );
  const child = spawn(process.execPath, [script, folder], { stdio: ['ignore', 'pipe', 'inherit'] });
  return new Promise((ok, fail) => {
    child.stdout.once('data', (d) => ok({ child, url: `http://127.0.0.1:${String(d).trim()}` }));
    child.once('error', fail);
  });
}

let step = 0;
const ok = (msg) => console.log(`  ok ${++step}  ${msg}`);

async function main() {
  // 30 accounts: the credit-curve checks need operators credited by many different customers.
  const anvil = spawn(findAnvil(), ['--port', String(PORT), '--silent', '--accounts', '30'], { stdio: 'ignore' });
  let docServer = null;
  try {
    await waitForRpc();
    const [admin, operator, customer, nobody, merchant, claimer, ...spare] = await wallet.getAddresses();

    // ── deploy and configure, in the mainnet runbook order: one contract, two Safe steps ──
    const usdt = await deploy('MockUSDT', [], admin);
    const registry = await deploy('MockRegistry', [], admin);
    const vault = await deploy('JobVault', [usdt.address, registry.address, admin], admin);
    await write(registry, 'setHandle', [operator, 'alice'], admin);
    await write(registry, 'setHandle', [customer, 'carol'], admin);
    await write(vault, 'setMaxJobPayment', [u('5')], admin);
    await write(vault, 'setPaused', [false], admin);
    await write(usdt, 'mint', [customer, u('30')], admin);

    const dir = mkdtempSync(join(tmpdir(), 'floatline-e2e-'));
    const docs = join(dir, 'docs');
    mkdirSync(docs);
    docServer = await startDocServer(docs);
    const baseConfig = {
      chainId: 31337,
      rpcUrls: [RPC],
      explorer: '',
      jobVault: vault.address,
      usdt: usdt.address,
      registry: registry.address,
      deploymentBlock: 0,
      logChunkSize: 5000,
      merchant: { address: merchant, baseUrl: '' },
    };
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(baseConfig));
    // The same deployment with apiUrl set, used only where a note's text is read.
    const apiConfigPath = join(dir, 'api', 'config.json');
    mkdirSync(dirname(apiConfigPath));
    writeFileSync(apiConfigPath, JSON.stringify({ ...baseConfig, apiUrl: docServer.url }));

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
    const cliApi = (...args) => cliWith({ FLOATLINE_CONFIG: apiConfigPath, FLOATLINE_STATE: statePath }, ...args);
    // "Publish" a note to the stand-in API: the file is served under its own hash.
    const serveNote = (file) => copyFileSync(file, join(docs, keccak256(readFileSync(file))));
    // What `baw contract-call execute` does: send exactly the calldata the CLI produced.
    const send = async (cd, from) => mined(await wallet.sendTransaction({ to: cd.to, data: cd.data, value: 0n, account: from }));
    const erc20 = parseAbi(['function allowance(address,address) view returns (uint256)', 'function balanceOf(address) view returns (uint256)', 'function transfer(address,uint256) returns (bool)']);
    const balance = (who) => pub.readContract({ address: usdt.address, abi: erc20, functionName: 'balanceOf', args: [who] });

    // ── reads before anything happens ──
    const status = cli('status');
    assert.equal(status.acceptingNewJobs, true);
    assert.equal(status.asksAndReleasesOpen, true);
    assert.equal(status.jobVault.maxJobPrice, '5.00');
    assert.equal(status.jobVault.releasedEarlyOnLiveJobs, '0.00');
    assert.equal(status.floatPool, undefined);
    assert.equal(status.rules.smallestAsk, '0.10');
    assert.equal(status.rules.asksPerJob, 3);
    assert.equal(status.rules.creditAndPenaltyLine, '1.00');
    assert.equal(status.rules.creditsOneCustomerCanGrant, 3);
    assert.ok(status.note.includes('no protocol fee; each user pays BSC network gas'));
    ok('status reads JobVault alone: the job price range, escrow and the early-release rules');

    let credit = cli('credit', '--address', operator);
    assert.equal(credit.hasAgentId, true);
    assert.equal(credit.handle, 'alice.ai');
    assert.equal(credit.agentId, keccak256(toBytes('alice')));
    assert.equal(credit.advanceRate, '50.00%');
    assert.equal(credit.limit.usdt, '1.80');
    assert.equal(credit.asCustomer.creditsGranted, 0);
    assert.equal(credit.advanceEligibleAsCustomer, undefined);
    assert.equal(cli('credit', '--address', nobody).hasAgentId, false);
    ok('credit: new Agent ID starts at 50% and 1.80, with its customer side; non-holder is reported as such');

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
    assert.equal(job.advance.status, 'None');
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
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), u('3'));
    assert.equal(cli('resume', '--job', jobId, '--address', customer).nextStep.action, 'fund');
    const fund = cli('calldata', 'fund', '--job', jobId, '--from', customer);
    assert.equal(fund.allowance.state, 'exact');
    await send(fund, customer);
    assert.equal(cli('job', '--job', jobId).status, 'Funded');
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), 0n);
    ok('approve is for exactly the job price; resume then says fund; fund escrows it and leaves no allowance');

    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.status, 'Funded');
    assert.equal(resumed.role, 'operator');
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.equal(resumed.nextStep.option.action, 'requestAdvance');
    assert.ok(resumed.nextStep.option.text.includes('3 ask(s) left'));
    assert.ok(resumed.nextStep.option.command.includes('--amount'));
    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, null);
    assert.equal(cli('resume', '--job', jobId, '--address', nobody).role, 'none');
    ok('resume at Funded: the operator starts work, and asking is an option (3 left); the customer waits');

    // ── quote: releasable, in words ──
    let quote = cli('quote', '--job', jobId);
    assert.equal(quote.ok, true);
    assert.equal(quote.canAsk, true);
    assert.equal(quote.cap.usdt, '1.50');
    assert.equal(quote.byRate.usdt, '1.50');
    assert.equal(quote.headroom.usdt, '1.80');
    assert.equal(quote.budget.usdt, '3.00');
    assert.equal(quote.limitedBy, 'rate');
    assert.ok(quote.limitedByText.includes('rate (50.00% of the 3.00 USDT price)'));
    assert.equal(quote.asksLeft, 3);
    assert.equal(quote.canRelease, false);
    assert.deepEqual(quote.releaseBlocker, { code: 8, text: 'No ask is open.' });
    assert.equal(quote.releaseRange, null);
    assert.equal(quote.askRange.max.usdt, '1.50');
    assert.ok(quote.note.includes('not collateral'));
    ok('quote reads releasable: cap 1.50 bound by the rate, 3 asks left, and why no release is possible, in words');

    // ── ask #1, with a note ──
    const noAmount = cli('calldata', 'requestAdvance', '--job', jobId, '--from', operator);
    assert.equal(noAmount.ok, false);
    assert.ok(noAmount.error.startsWith('usage: calldata requestAdvance'));
    const overCap = cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '1.51', '--from', operator);
    assert.equal(overCap.ok, false);
    assert.equal(overCap.error, 'over_cap');
    assert.equal(overCap.data, undefined);
    assert.ok(overCap.hint.includes('1.50 USDT, bound by'));
    const wrongCaller = cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '1.5', '--from', customer);
    assert.equal(wrongCaller.simulation.error, 'NotAuthorized');
    assert.ok(wrongCaller.simulation.hint.includes('only the operator asks'));
    ok('requestAdvance: no --amount is a usage error, above the cap is refused before any calldata, the wrong caller simulates to NotAuthorized');

    const askText = 'I am buying the 0.25 USDT dataset up front; this covers it and my first day.';
    const askNote1 = join(dir, 'note-ask-1.json');
    const n1 = cli('note', '--job', jobId, '--move', 'ask', '--ask-no', '1', '--amount', '1.5', '--text', askText, '--out', askNote1);
    assert.equal(n1.ok, true);
    const n1Bytes = readFileSync(askNote1);
    assert.equal(n1Bytes.toString('utf8'), JSON.stringify({ floatlineNote: 1, jobId, move: 'ask', askNo: 1, amountUSDT: '1.50', text: askText }));
    assert.equal(n1.noteHash, keccak256(n1Bytes));
    assert.ok(n1.notice.startsWith('Notes are public'));
    assert.ok(n1.use.includes(`calldata requestAdvance --job ${jobId} --amount 1.50 --note-file`));
    assert.equal(cli('note', '--job', jobId, '--move', 'ask', '--ask-no', '2', '--amount', '1.5', '--text', 'x', '--out', join(dir, 'n-bad.json')).ok, false);
    assert.ok(cli('note', '--job', jobId, '--move', 'ask', '--ask-no', '1', '--amount', '1.5', '--text', 'x'.repeat(601), '--out', join(dir, 'n-long.json')).error.includes('600'));
    assert.ok(cli('note', '--job', jobId, '--move', 'release', '--ask-no', '1', '--amount', '1', '--text', 'x', '--out', join(dir, 'n-early.json')).error.includes('No ask is open'));
    ok('note writes the canonical file and its hash and says notes are public; a wrong ask number, a long text or a move not possible is refused');

    const mismatched = cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '1.4', '--note-file', askNote1, '--from', operator);
    assert.equal(mismatched.ok, false);
    assert.ok(mismatched.error.includes('does not match this move (amountUSDT)'));
    const edited = join(dir, 'note-ask-1-edited.json');
    writeFileSync(edited, `${n1Bytes.toString('utf8')}\n`);
    assert.ok(cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '1.5', '--note-file', edited, '--from', operator).error.includes('canonical'));
    assert.ok(cli('publish', '--file', edited).error.includes('canonical'));
    ok('a note that says another amount, or an edited note, is refused before calldata; publish refuses the edited note too');

    const ask1 = cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '1.5', '--note-file', askNote1, '--from', operator);
    assert.equal(ask1.simulation.ok, true);
    assert.equal(ask1.to, vault.address);
    assert.equal(ask1.summary.askNo, 1);
    assert.equal(ask1.summary.amount.show, '1.50');
    assert.equal(ask1.summary.cap.show, '1.50');
    assert.equal(ask1.summary.minRelease.show, '0.375'); // A10: not rounded to 0.38
    assert.equal(ask1.summary.minRelease.usdt, '0.38');
    assert.equal(ask1.summary.noteHash, n1.noteHash);
    assert.ok(ask1.summary.text.includes('Asking moves no money, and the customer decides'));
    assert.equal(ask1.warning, undefined);
    await send(ask1, operator);
    serveNote(askNote1);
    ok('requestAdvance #1 for 1.50 with its note hash; the smallest release of it shows exactly 0.375, not 0.38');

    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.nextStep.action, 'answerAsk');
    assert.ok(resumed.nextStep.command.includes(`negotiation --job ${jobId}`));
    assert.ok(resumed.nextStep.text.includes('never pick one for them'));
    assert.deepEqual(resumed.nextStep.choices.map((c) => c.choice), ['release all', 'release part', 'decline']);
    assert.ok(resumed.nextStep.choices[0].command.includes('--ask-no 1 --full'));
    assert.ok(resumed.nextStep.choices[2].command.includes('declineAdvance') && resumed.nextStep.choices[2].command.includes('--ask-no 1'));
    assert.equal(resumed.nextStep.choices[1].range.min.show, '0.375');
    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.ok(resumed.nextStep.text.includes('waiting for the customer\'s answer; do not ask again'));
    assert.equal(resumed.nextStep.option, undefined);
    ok('resume after the ask: the customer gets three choices tied to ask #1 and no pick; the operator is not offered a re-ask');

    let neg = cliApi('negotiation', '--job', jobId);
    assert.equal(neg.ok, true);
    assert.equal(neg.logsComplete, true);
    assert.equal(neg.negotiation.status, 'Asked');
    assert.equal(neg.negotiation.openAskNo, 1);
    let asksInThread = neg.thread.filter((t) => t.kind === 'ask');
    assert.equal(asksInThread.length, 1);
    assert.equal(asksInThread[0].note.status, 'shown');
    assert.equal(asksInThread[0].note.text, askText);
    assert.equal(asksInThread[0].capAtAsk.usdt, '1.50');
    assert.ok(neg.records.operator.text.startsWith('Record: rate 50.00%, limit 1.80, credited 0 from 0 customer(s), write-offs 0'));
    assert.equal(neg.records.customer.creditsGranted, 0);
    assert.equal(neg.ifWalkAway.customerRecovers.usdt, '3.00');
    assert.equal(neg.choices.length, 3);
    assert.ok(neg.choicesNote.includes('Never pick one for them'));
    assert.ok(neg.thread.some((t) => t.kind === 'system' && t.text.startsWith('Funded')));
    assert.equal(cli('negotiation', '--job', jobId).thread.find((t) => t.kind === 'ask').note.status, 'not fetched'); // no apiUrl
    ok('negotiation: the ask with its hash-checked note, both records, the walk-away line and the customer\'s three choices');

    // ── decline #1 with a suggestion ──
    assert.ok(cli('calldata', 'declineAdvance', '--job', jobId, '--suggest', '1', '--from', customer).error.includes('--ask-no'));
    assert.equal(cli('calldata', 'declineAdvance', '--job', jobId, '--ask-no', '2', '--from', customer).error, 'stale_ask');
    assert.equal(cli('calldata', 'declineAdvance', '--job', jobId, '--ask-no', '1', '--suggest', '1.5', '--from', customer).error, 'suggestion_not_lower');
    assert.equal(cli('calldata', 'declineAdvance', '--job', jobId, '--ask-no', '1', '--suggest', '0.05', '--from', customer).error, 'suggestion_too_small');
    const declineText = 'I would release 1.00 now and the rest at delivery.';
    const declineNote = join(dir, 'note-decline-1.json');
    const nd = cli('note', '--job', jobId, '--move', 'decline', '--ask-no', '1', '--suggest', '1', '--text', declineText, '--out', declineNote);
    assert.equal(nd.note.amountUSDT, '1.50');
    assert.equal(nd.note.suggestedUSDT, '1.00');
    const decline = cliApi('calldata', 'declineAdvance', '--job', jobId, '--ask-no', '1', '--suggest', '1', '--note-file', declineNote, '--from', customer);
    assert.equal(decline.simulation.ok, true);
    assert.equal(decline.summary.answering.askNo, 1);
    assert.equal(decline.summary.answering.exactAmount, '1.50');
    assert.equal(decline.summary.answering.note.hash, n1.noteHash);
    assert.equal(decline.summary.answering.note.status, 'shown');
    assert.ok(decline.summary.text.includes(`Ask #1 for exactly 1.50 USDT, note ${n1.noteHash} (hash-checked): "${askText}"`));
    assert.equal(decline.summary.suggested.show, '1.00');
    assert.ok(decline.summary.text.includes('It is not binding'));
    assert.equal(decline.summary.noteHash, nd.noteHash);
    await send(decline, customer);
    serveNote(declineNote);
    assert.equal(await balance(operator), 0n);
    ok('declineAdvance needs --ask-no; a wrong number, a suggestion not lower or too small are refused; the summary repeats ask #1, its note hash and hash-checked text');

    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.nextStep.option.action, 'requestAdvance');
    assert.ok(resumed.nextStep.option.text.startsWith('The customer declined the last ask'));
    assert.ok(resumed.nextStep.option.text.includes('2 ask(s) left'));
    assert.equal(cli('resume', '--job', jobId, '--address', customer).nextStep.action, null);
    assert.equal(cli('quote', '--job', jobId).advanceStatus, 'Declined');
    ok('resume after the decline: the operator may ask again (2 left); the customer waits');

    // ── ask #2 at the suggestion ──
    const ask2 = cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '1', '--from', operator);
    assert.equal(ask2.summary.askNo, 2);
    assert.equal(ask2.summary.amount.show, '1.00');
    assert.equal(ask2.summary.noteHash, null);
    await send(ask2, operator);
    neg = cliApi('negotiation', '--job', jobId);
    asksInThread = neg.thread.filter((t) => t.kind === 'ask');
    assert.equal(asksInThread[0].outcome, 'declined, suggested 1.00');
    assert.equal(asksInThread[1].label, 'Ask #2 (accepted the suggestion)');
    assert.equal(neg.thread.find((t) => t.kind === 'decline').note.text, declineText);
    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.nextStep.action, 'answerAsk');
    assert.ok(resumed.nextStep.choices[0].command.includes('--ask-no 2 --full'));
    ok('ask #2 at the suggested 1.00 is labelled "accepted the suggestion"; resume ties the customer\'s choices to ask #2');

    // ── a release built for the ask the user reviewed earlier is refused (A9) ──
    const stale = cli('calldata', 'releaseAdvance', '--job', jobId, '--ask-no', '1', '--full', '--from', customer);
    assert.equal(stale.ok, false);
    assert.equal(stale.error, 'stale_ask');
    assert.equal(stale.data, undefined);
    assert.equal(stale.currentAsk.askNo, 2);
    assert.ok(stale.hint.includes('Review ask #2 with the user from the start'));
    assert.ok(cli('calldata', 'releaseAdvance', '--job', jobId, '--full', '--from', customer).error.includes('--ask-no'));
    assert.ok(cli('calldata', 'releaseAdvance', '--job', jobId, '--ask-no', '2', '--from', customer).error.startsWith('usage'));
    assert.ok(cli('calldata', 'releaseAdvance', '--job', jobId, '--ask-no', '2', '--full', '--amount', '1', '--from', customer).error.startsWith('usage'));
    ok('a release for stale ask #1 is refused before any calldata, with a fresh-review hint; --ask-no and exactly one of --full / --amount are required');

    // ── A9 completeness: with the log lookup failing, no answer is built from a half-read ask ──
    const logsDown = { FLOATLINE_LOGS_RPC_URL: `${docServer.url}/rpc-down` };
    const blindRelease = cliWith(logsDown, 'calldata', 'releaseAdvance', '--job', jobId, '--ask-no', '2', '--full', '--from', customer);
    assert.equal(blindRelease.ok, false);
    assert.equal(blindRelease.error, 'review_incomplete');
    assert.equal(blindRelease.data, undefined);
    assert.equal(blindRelease.askNo, 2);
    assert.equal(blindRelease.reason, 'log lookup failed');
    assert.ok(blindRelease.hint.includes('Nothing was built'));
    assert.ok(blindRelease.hint.includes('Retry') && blindRelease.hint.includes('check ask #2 on the explorer'));
    const blindDecline = cliWith(logsDown, 'calldata', 'declineAdvance', '--job', jobId, '--ask-no', '2', '--from', customer);
    assert.equal(blindDecline.error, 'review_incomplete');
    assert.equal(blindDecline.data, undefined);
    for (const r of [blindRelease, blindDecline]) assert.ok(!JSON.stringify(r).includes('hash unknown'));
    ok('A9: when the ask\'s event cannot be read (log RPC down), release and decline return review_incomplete: retry or check the explorer, no calldata');

    // ── release ask #2 in full ──
    const release = cliApi('calldata', 'releaseAdvance', '--job', jobId, '--ask-no', '2', '--full', '--from', customer);
    assert.equal(release.simulation.ok, true);
    assert.equal(release.summary.amount.show, '1.00');
    const relText = release.summary.text;
    assert.ok(relText.startsWith(`You are releasing 1.00 of your escrowed 3.00 USDT to ${operator} (alice.ai).`));
    assert.ok(relText.includes('Record: rate 50.00%, limit 1.80, credited 0 from 0 customer(s), write-offs 0 (0 of 1 USDT or more), lost 0.00'));
    assert.ok(relText.includes('The contract would allow at most 1.50 USDT (bound by the operator Agent ID\'s rate'));
    assert.ok(relText.endsWith('If they do not deliver, you can get back only 2.00 USDT; 1.00 USDT is written off against their Agent ID; nobody reimburses you.'));
    assert.equal(release.summary.walkAway.customerRecovers.usdt, '2.00');
    assert.equal(release.summary.walkAway.keptByOperator.usdt, '1.00');
    assert.ok(release.summary.yourRecord.startsWith('Record as a customer: 0 write-off(s)'));
    assert.equal(release.summary.answering.askNo, 2);
    assert.equal(release.summary.answering.note.status, 'none'); // a read event with a zero note hash: a complete no-note ask
    assert.ok(release.summary.answeringText.startsWith('Ask #2 for exactly 1.00 USDT, no note.'));
    assert.ok(release.summary.creditLine.includes('at least 1 USDT: if you accept the delivery yourself'));
    assert.ok(release.summary.creditLine.includes('their rate goes from 50.00% to 55.00%, and their limit goes from 1.80 to 2.30 USDT'));
    assert.ok(release.summary.creditLine.includes('If it is written off, their rate goes from 50.00% to 35.00%, and their remaining limit is left at 0.80 USDT instead of going back to 1.80 USDT'));
    assert.equal(release.summary.operatorEffects.ifCredited.rate, '55.00%');
    assert.ok(release.summary.kind.startsWith('release all'));
    assert.equal(release.warning, undefined);
    const released = await send(release, customer);
    assert.equal(await balance(operator), u('1'));
    const releaseTx = cli('tx', '--hash', released.transactionHash);
    assert.deepEqual(releaseTx.usdtTransfersInOrder.map((t) => [t.from, t.to, t.amount]), [['JobVault', operator, '1.00']]);
    const relEvent = releaseTx.events.find((e) => e.event === 'AdvanceReleased');
    assert.equal(relEvent.args.cap, u('1.5').toString()); // the cap measured before the money moved
    ok('releaseAdvance --ask-no 2 --full: the walk-away summary (amount, record, cap and what binds it, what is lost); 1.00 lands with the operator');

    resumed = cli('resume', '--job', jobId);
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.ok(resumed.nextStep.text.includes('1.00 USDT of the price was released to you early: deliver before the deadline'));
    assert.equal(resumed.nextStep.option, undefined);
    resumed = cli('resume', '--job', jobId, '--address', customer);
    assert.equal(resumed.nextStep.action, null);
    assert.ok(resumed.nextStep.text.includes('the customer can refund only 2.00 USDT'));
    quote = cli('quote', '--job', jobId);
    assert.equal(quote.askBlocker.code, 4);
    assert.equal(quote.releaseBlocker.code, 4);
    assert.equal(quote.advanceStatus, 'Released');
    assert.equal(quote.inEscrow.usdt, '2.00');
    assert.equal(cli('calldata', 'requestAdvance', '--job', jobId, '--amount', '0.2', '--from', operator).error, 'ask_blocked');
    ok('resume after the release: the operator is told to deliver before the deadline and offered no ask; quote says one release per job');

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
    assert.equal(deliver.summary.reviewPeriod, '3d 0h');
    assert.ok(deliver.summary.reviewEndsIfConfirmedNow);
    assert.ok(deliver.note.includes('reviewEnds'));
    const delivered = await send(deliver, operator);
    job = cli('job', '--job', jobId);
    assert.equal(job.status, 'Delivered');
    assert.equal(job.deliveryHash, cli('hash-file', deliverable).hash);
    const deliveredTx = cli('tx', '--hash', delivered.transactionHash);
    assert.equal(deliveredTx.review.jobId, jobId);
    assert.equal(deliveredTx.review.reviewEnds, job.reviewEnds);
    assert.equal(Date.parse(job.reviewEnds) - Date.parse(job.deliveredAt), 3 * 86400 * 1000);
    ok('submitDelivery shows the review period; after it, tx --hash gives the review cutoff (delivery + 3 days, read from the vault)');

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
    assert.deepEqual(tx.usdtTransfersInOrder.map((t) => [t.from, t.to, t.amount]), [['JobVault', operator, '2.00']]);
    const creditIdx = tx.events.findIndex((e) => e.event === 'CreditRepaymentRecorded');
    assert.equal(tx.events[creditIdx].args.credited, true);
    assert.equal(tx.events[creditIdx - 1].event, 'AdvanceSettled');
    assert.equal(tx.events[creditIdx + 1].event, 'RateChanged');
    assert.equal(tx.events[creditIdx + 1].logIndex, tx.events[creditIdx].logIndex + 1);
    assert.ok(tx.events.some((e) => e.event === 'SettlementRecorded' && e.args.explicitCustomerAcceptance === true));
    assert.equal(tx.events.find((e) => e.event === 'JobSettled').args.releasedEarly, u('1').toString());
    ok('acceptDelivery after a 1.00 release: the vault pays the operator the remaining 2.00, credited, RateChanged right after');

    credit = cli('credit', '--address', operator);
    assert.equal(credit.advanceRate, '55.00%');
    assert.equal(credit.limit.usdt, '2.30');
    assert.equal(credit.creditedRepayments, 1);
    assert.equal(credit.repayments, 1);
    assert.equal(credit.settledJobs, 1);
    assert.equal(cli('credit', '--address', customer).asCustomer.creditsGranted, 1);
    neg = cli('negotiation', '--job', jobId);
    assert.equal(neg.negotiation.status, 'Settled');
    assert.equal(neg.ifWalkAway, null);
    assert.ok(neg.thread.some((t) => t.text === 'Settled: 2.00 USDT to the operator at settlement, after 1.00 released early'));
    assert.ok(neg.thread.some((t) => t.text === 'The operator\'s Agent ID was credited for this job'));
    assert.equal(cli('resume', '--job', jobId).nextStep.text, 'This job is finished (Accepted). Nothing to do.');
    ok('credit after one accepted job with a 1.00 release: 55% and 2.30; the customer granted 1 credit; the thread shows the settlement');

    // ── a second job: exact amounts at the 1 USDT line, a cash counter, then a walk-away ──
    const create2 = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--from', operator);
    await send(create2, operator);
    const job2 = create2.jobId;
    await send(cli('calldata', 'approve', '--job', job2), customer);
    await send(cli('calldata', 'fund', '--job', job2), customer);
    assert.equal(cli('calldata', 'refund', '--job', job2).warning, undefined);
    assert.equal(cli('quote', '--job', job2).cap.usdt, '1.65'); // 55% of 3.00

    const a999 = cli('calldata', 'requestAdvance', '--job', job2, '--amount', '0.999', '--from', operator);
    assert.equal(a999.summary.amount.usdt, '1.00'); // what 2-decimal rounding alone would say
    assert.equal(a999.summary.amount.show, '0.999');
    assert.ok(a999.summary.text.includes('release 0.999 USDT'));
    assert.ok(a999.summary.creditLine.startsWith('0.999 USDT is below 1 USDT'));
    const a100 = cli('calldata', 'requestAdvance', '--job', job2, '--amount', '1', '--from', operator);
    assert.equal(a100.summary.amount.show, '1.00');
    assert.ok(!a100.summary.creditLine.includes('below 1 USDT'));
    ok('A10 on an ask: 0.999 is shown as 0.999, never 1.00, and said to be below the 1 USDT line; 1 shows as 1.00');

    const askNote2 = join(dir, 'note-job2-ask-1.json');
    const n2 = cli('note', '--job', job2, '--move', 'ask', '--ask-no', '1', '--amount', '1.5', '--text', 'Same work as last time.', '--out', askNote2);
    await send(cli('calldata', 'requestAdvance', '--job', job2, '--amount', '1.5', '--note-file', askNote2, '--from', operator), operator);
    // Not published yet, then a file served under the hash that is not the note: neither is shown.
    let shownNote = cliApi('negotiation', '--job', job2).thread.find((t) => t.kind === 'ask').note;
    assert.equal(shownNote.status, 'not published');
    assert.equal(shownNote.text, undefined);
    writeFileSync(join(docs, n2.noteHash), readFileSync(askNote2, 'utf8').replace('Same work', 'Pay me now, it is safe'));
    shownNote = cliApi('negotiation', '--job', job2).thread.find((t) => t.kind === 'ask').note;
    assert.equal(shownNote.status, 'does not match, hidden');
    assert.equal(shownNote.text, undefined);
    const tamperedRelease = cliApi('calldata', 'releaseAdvance', '--job', job2, '--ask-no', '1', '--amount', '0.6', '--from', customer);
    assert.equal(tamperedRelease.summary.answering.note.status, 'does not match, hidden');
    assert.ok(!JSON.stringify(tamperedRelease).includes('Pay me now'));
    ok('a note not yet published, or a served file that does not hash to the on-chain value, is never shown as the note');

    quote = cli('quote', '--job', job2);
    assert.equal(quote.releaseRange.min.show, '0.375');
    assert.equal(quote.releaseRange.max.show, '1.50');
    assert.ok(quote.releaseRange.text.includes('from 0.375 to 1.50 USDT'));
    const tooSmall = cli('calldata', 'releaseAdvance', '--job', job2, '--ask-no', '1', '--amount', '0.37', '--from', customer);
    assert.equal(tooSmall.error, 'below_minimum_release');
    assert.ok(tooSmall.hint.includes('exactly 0.375 USDT'));
    assert.equal(cli('calldata', 'releaseAdvance', '--job', job2, '--ask-no', '1', '--amount', '1.6', '--from', customer).error, 'above_ask');

    const r999 = cli('calldata', 'releaseAdvance', '--job', job2, '--ask-no', '1', '--amount', '0.999', '--from', customer);
    assert.equal(r999.simulation.ok, true);
    assert.equal(r999.summary.amount.show, '0.999');
    assert.equal(r999.summary.walkAway.customerRecovers.show, '2.001');
    assert.ok(r999.summary.text.startsWith('You are releasing 0.999 of your escrowed 3.00 USDT'));
    assert.ok(r999.summary.text.endsWith('you can get back only 2.001 USDT; 0.999 USDT is written off against their Agent ID; nobody reimburses you.'));
    assert.ok(r999.summary.creditLine.startsWith('0.999 USDT is below 1 USDT'));
    const r100 = cli('calldata', 'releaseAdvance', '--job', job2, '--ask-no', '1', '--amount', '1', '--from', customer);
    assert.equal(r100.summary.amount.show, '1.00');
    assert.ok(r100.summary.text.includes('you can get back only 2.00 USDT; 1.00 USDT is written off'));
    ok('A10 on a release: 0.999 and its 2.001 remainder are shown exactly; the minimum shows as exactly 0.375; 1 shows as 1.00');

    const part = cli('calldata', 'releaseAdvance', '--job', job2, '--ask-no', '1', '--amount', '0.6', '--from', customer);
    assert.ok(part.summary.kind.includes('a counter paid in cash'));
    assert.ok(part.summary.answeringText.includes('You release 0.60 of the 1.50 asked'));
    assert.ok(part.summary.text.includes('Record: rate 55.00%, limit 2.30, credited 1 from 1 customer(s)'));
    const opBefore = await balance(operator);
    await send(part, customer);
    assert.equal((await balance(operator)) - opBefore, u('0.6'));
    neg = cli('negotiation', '--job', job2);
    assert.equal(neg.thread.find((t) => t.kind === 'release').label, 'Released part');
    assert.equal(neg.thread.find((t) => t.kind === 'ask').outcome, 'released part');
    assert.ok(neg.ifWalkAway.line.includes('the customer can get back 2.40 USDT; the 0.60 USDT already released stays with the operator'));
    ok('a cash counter: ask 1.50, the customer releases 0.60 in one transaction; the thread says "Released part"');

    // The operator walks away (concedes a refund): the customer gets the 2.40 left, 0.60 is written off.
    const refund2 = cli('calldata', 'refund', '--job', job2, '--from', operator);
    assert.ok(refund2.warning.startsWith('0.60 USDT of the 3.00 USDT price was released to the operator early.'));
    assert.ok(refund2.warning.includes('only what is still in escrow (2.40 USDT)'));
    assert.ok(refund2.warning.includes('below 1 USDT, so the rate does not drop'));
    assert.ok(refund2.warning.includes('Nobody reimburses the customer'));
    assert.equal(refund2.summary.customerGetsBack.usdt, '2.40');
    const custBefore = await balance(customer);
    const refundTx = cli('tx', '--hash', (await send(refund2, operator)).transactionHash);
    assert.equal((await balance(customer)) - custBefore, u('2.4'));
    assert.equal(refundTx.events.find((e) => e.event === 'AdvanceWrittenOff').args.penalty, false);
    credit = cli('credit', '--address', operator);
    assert.equal(credit.advanceRate, '55.00%');
    assert.equal(credit.writeOffs, 1);
    assert.equal(credit.penalties, 0);
    assert.equal(credit.lostPrincipal.usdt, '0.60');
    assert.equal(credit.headroom.usdt, '1.70');
    const custCredit = cli('credit', '--address', customer);
    assert.equal(custCredit.asCustomer.writeOffs, 1);
    assert.equal(custCredit.asCustomer.writtenOff.usdt, '0.60');
    neg = cli('negotiation', '--job', job2);
    assert.equal(neg.negotiation.status, 'WrittenOff');
    assert.ok(neg.thread.some((t) => t.text === 'Written off: 0.60 USDT against the operator\'s Agent ID'));
    assert.ok(neg.thread.some((t) => t.text === 'Refunded: 2.40 USDT back to the customer'));
    ok('a walk-away refund after a 0.60 release: the customer gets 2.40, 0.60 is written off on both records, no rate cut below 1 USDT');

    // ── listings ──
    const mine = cli('jobs', '--mine', operator);
    assert.equal(mine.total, 2);
    assert.deepEqual(mine.jobs.map((j) => j.status).sort(), ['Accepted', 'Refunded']);
    assert.equal(cli('jobs', '--open').total, 0);
    assert.equal(cli('jobs', '--customer', nobody).total, 0);
    ok('jobs: lists by party and by open status');

    assert.equal(cli('job', '--job', `0x${'11'.repeat(32)}`).ok, false);
    assert.equal(cli('quote', '--job', `0x${'11'.repeat(32)}`).error, 'unknown_job');
    quote = cli('quote', '--job', jobId);
    assert.equal(quote.canAsk, false);
    assert.equal(quote.askBlocker.code, 2);
    ok('an unknown job is reported, not thrown; a settled job quotes no ask, with the reason');

    // ── A10 on the cap: a 0.999 budget binds the cap, and neither is ever said as 1.00 ──
    const create999 = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '2', '--budget', '0.999', '--terms-file', termsPath);
    await send(create999, operator);
    const job999 = create999.jobId;
    await send(cli('calldata', 'approve', '--job', job999), customer);
    await send(cli('calldata', 'fund', '--job', job999), customer);
    quote = cli('quote', '--job', job999);
    assert.equal(quote.limitedBy, 'budget');
    assert.equal(quote.cap.usdt, '1.00'); // what 2-decimal rounding alone would say
    assert.equal(quote.cap.show, '0.999');
    assert.equal(quote.budget.show, '0.999');
    assert.equal(quote.askRange.max.show, '0.999');
    assert.ok(quote.limitedByText.includes('The cap is 0.999 USDT, bound by the job\'s budget (0.999 USDT)'));
    const ask999 = cli('calldata', 'requestAdvance', '--job', job999, '--amount', '0.5', '--from', operator);
    assert.equal(ask999.simulation.ok, true);
    assert.equal(ask999.summary.cap.show, '0.999');
    assert.equal(ask999.summary.minRelease.show, '0.125');
    assert.ok(ask999.summary.text.includes('The cap is 0.999 USDT, bound by the job\'s budget (0.999 USDT).'));
    assert.ok(ask999.summary.creditLine.includes('your rate would stay at 55.00%'));
    await send(ask999, operator);
    const rel999 = cli('calldata', 'releaseAdvance', '--job', job999, '--ask-no', '1', '--full', '--from', customer);
    assert.equal(rel999.simulation.ok, true);
    assert.equal(rel999.summary.cap.show, '0.999');
    assert.ok(rel999.summary.text.includes('The contract would allow at most 0.999 USDT (bound by the job\'s budget (0.999 USDT)).'));
    assert.ok(!rel999.summary.text.includes('1.00 USDT'));
    await send(cli('calldata', 'refund', '--job', job999), operator); // nothing released: the full price goes back
    ok('A10 on the cap: a 0.999 budget is said as 0.999, never 1.00, in quote, the ask and the release, for the cap and for what binds it');

    // ── posted jobs: the customer posts and escrows, another holder claims ──
    await write(registry, 'setHandle', [claimer, 'erin'], admin);
    const postedTerms = join(dir, 'posted-terms.json');
    const pt = cli('terms', '--out', postedTerms, '--title', 'Setup check', '--deliverable', 'A transcript of a clean install',
      '--criteria', 'every step run|first failing step named', '--posted', '--customer', customer, '--price', '3', '--budget', '1');
    assert.equal(pt.terms.operator, 'any Agent ID holder who claims this posted job');

    // An approval always comes from a job: a bare amount, or one that is not the price, is refused.
    const bare = cli('calldata', 'approve', '--amount', '30');
    assert.equal(bare.ok, false);
    assert.ok(bare.error.includes('must come from a job'));
    const postArgs = ['--from', customer, '--price', '3', '--budget', '1', '--terms-file', postedTerms, '--deadline-hours', '48'];
    const tooMuch = cli('calldata', 'approve', '--post', ...postArgs, '--amount', '30');
    assert.equal(tooMuch.ok, false);
    assert.ok(tooMuch.error.includes('not this job\'s price'));
    const unlimited = cli('calldata', 'approve', '--post', ...postArgs, '--amount', '115792089237316195423570985008687907853269984665640564039457584007913129639935');
    assert.equal(unlimited.ok, false);
    assert.ok(unlimited.error.includes('unlimited'));
    assert.equal(existsSync(statePath) && savedJobs().some((e) => e.kind === 'posted'), false); // nothing refused was saved
    assert.ok(cli('calldata', 'revoke', '--spender', 'pool').error.includes('only be vault'));
    ok('approve: a bare amount, an amount that is not the price, and an unlimited amount are all refused; there is no pool to approve');

    const approvePost = cli('calldata', 'approve', '--post', ...postArgs);
    assert.equal(approvePost.ok, true);
    assert.equal(approvePost.simulation.ok, true);
    assert.equal(approvePost.summary.amount.usdt, '3.00');
    assert.equal(approvePost.allowance.state, 'short');
    assert.ok(approvePost.then.includes('calldata postJob') && approvePost.then.includes(`--salt ${approvePost.salt}`));
    await send(approvePost, customer);
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), u('3'));
    const post = cli('calldata', 'postJob', ...postArgs);
    assert.equal(post.simulation.ok, true);
    assert.equal(post.jobId, approvePost.jobId); // the approval and the post are the same draft
    assert.equal(post.saltReused, true);
    assert.equal(post.allowance.state, 'exact');
    assert.equal(post.jobId, cli('job-id', '--posted', '--customer', customer, '--salt', post.salt).jobId);
    await send(post, customer);
    const postedId = post.jobId;
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), 0n);

    const waiting = cli('job', '--job', postedId);
    assert.equal(waiting.status, 'Posted');
    assert.equal(waiting.operator, null);
    assert.equal(waiting.operatorAgentId, null);
    assert.equal(waiting.advance.inEscrow.usdt, '3.00');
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
    assert.ok(claimStep.nextStep.timeToDeliver.hoursLeft > 47);
    assert.ok(claimStep.nextStep.text.includes('left to deliver') && !claimStep.nextStep.text.includes('before the customer can refund'), 'resume describes the delivery window independently of refunds');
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
    assert.ok(claim.summary.advance.includes('the customer decides'));
    assert.ok(claim.summary.timeToDeliver.hoursLeft > 47 && claim.summary.timeToDeliver.hoursLeft <= 48);
    assert.equal(claim.summary.timeToDeliver.minHours, 12);
    assert.equal(claim.warning, undefined);
    await send(claim, claimer);
    const claimedJob = cli('job', '--job', postedId);
    assert.equal(claimedJob.status, 'Funded');
    assert.equal(getAddress(claimedJob.operator), getAddress(claimer));
    assert.equal(cli('calldata', 'claimJob', '--job', postedId, '--terms-file', postedTerms, '--from', operator).ok, false);
    ok('claimJob: wrong terms, no Agent ID and own job refused; no eligibility read; the claim binds the operator and funds the job');

    resumed = cli('resume', '--job', postedId, '--address', claimer);
    assert.equal(resumed.status, 'Funded');
    assert.equal(resumed.role, 'operator');
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.equal(resumed.nextStep.option.action, 'requestAdvance');
    assert.deepEqual(resumed.disagreements, []); // a claimed posted job is still the saved posted job
    resumed = cli('resume', '--job', postedId);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.nextStep.action, null);
    ok('posted job after the claim: resume gives the claimer startWork (ask optional) and the customer nothing to send');

    // erin is new: 50% of 3.00 is 1.50, the 1.00 budget binds.
    quote = cli('quote', '--job', postedId);
    assert.equal(quote.cap.usdt, '1.00');
    assert.equal(quote.limitedBy, 'budget');
    await send(cli('calldata', 'requestAdvance', '--job', postedId, '--amount', '1', '--from', claimer), claimer);
    const postedRelease = cli('calldata', 'releaseAdvance', '--job', postedId, '--ask-no', '1', '--full', '--from', customer);
    assert.ok(postedRelease.summary.text.includes(`to ${claimer} (erin.ai)`));
    assert.ok(postedRelease.summary.text.includes('(bound by the job\'s budget (1.00 USDT))'));
    await send(postedRelease, customer);

    // One live claim per Agent ID; the customer withdraws a second posted job nobody took.
    await send(cli('calldata', 'approve', '--post', '--from', customer, '--price', '2', '--terms-file', postedTerms), customer);
    const second = cli('calldata', 'postJob', '--from', customer, '--price', '2', '--terms-file', postedTerms);
    await send(second, customer);
    const limited = cli('calldata', 'claimJob', '--job', second.jobId, '--terms-file', postedTerms, '--from', claimer);
    assert.equal(limited.simulation.error, 'ClaimLimit');
    const before = await balance(customer);
    await send(cli('calldata', 'cancelPosted', '--job', second.jobId), customer);
    assert.equal((await balance(customer)) - before, u('2'));
    assert.equal(cli('job', '--job', second.jobId).status, 'Cancelled');

    await send(cli('calldata', 'startWork', '--job', postedId), claimer);
    const work = join(dir, 'posted-delivery.md');
    writeFileSync(work, '# Clean install transcript\n');
    await send(cli('calldata', 'submitDelivery', '--job', postedId, '--file', work), claimer);
    const accept = await send(cli('calldata', 'acceptDelivery', '--job', postedId), customer);
    const settled = cli('tx', '--hash', accept.transactionHash);
    assert.deepEqual(settled.usdtTransfersInOrder.map((t) => [t.from, t.to, t.amount]), [['JobVault', claimer, '2.00']]);
    const mineClaimed = cli('jobs', '--mine', claimer);
    assert.deepEqual(mineClaimed.jobs.map((j) => j.status), ['Accepted']);
    assert.equal(cli('credit', '--address', customer).asCustomer.creditsGranted, 2);
    ok('posted job: release bound by the budget, one live claim per Agent ID, withdrawal refunds the customer, settlement pays the rest');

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

    // A post approved but never sent: the approval saved the draft, so resume finds it, offers the
    // post (same salt) and, separately, a revoke in case the user is not posting after all.
    const postedState = { FLOATLINE_STATE: join(dir, 'posted-state', 'jobs.json') };
    const approveUnsent = cliWith(postedState, 'calldata', 'approve', '--post', '--from', customer, '--price', '2', '--terms-file', postedTerms);
    assert.equal(approveUnsent.state.saved, true);
    await send(approveUnsent, customer);
    resumed = cliWith(postedState, 'resume', '--job', approveUnsent.jobId);
    assert.equal(resumed.onChain, false);
    assert.equal(resumed.role, 'customer');
    assert.equal(resumed.allowance.state, 'exact');
    assert.equal(resumed.nextStep.action, 'postJob');
    assert.equal(resumed.nextStep.revoke.action, 'revoke');
    assert.ok(resumed.nextStep.revoke.command.includes(`calldata revoke --from ${customer}`));
    ok('a post approved but never sent: resume offers the post with the saved salt, and a separate revoke');

    const unsentPost = cliWith(postedState, 'calldata', 'postJob', '--from', customer, '--price', '2', '--terms-file', postedTerms);
    assert.equal(unsentPost.state.saved, true);
    assert.equal(unsentPost.jobId, approveUnsent.jobId);
    resumed = cliWith(postedState, 'resume', '--job', unsentPost.jobId);
    assert.equal(resumed.onChain, false);
    assert.equal(resumed.salt, unsentPost.salt);
    assert.equal(resumed.nextStep.action, 'postJob');
    assert.ok(resumed.rebuild.includes('calldata postJob') && resumed.rebuild.includes(`--salt ${unsentPost.salt}`));
    const revokeUnsent = cli('calldata', 'revoke', '--from', customer);
    assert.equal(revokeUnsent.to, usdt.address);
    assert.equal(revokeUnsent.summary.amount.usdt, '0.00');
    assert.equal(revokeUnsent.summary.currentAllowance.usdt, '2.00');
    assert.equal(revokeUnsent.simulation.ok, true);
    await send(revokeUnsent, customer);
    assert.equal(await pub.readContract({ address: usdt.address, abi: erc20, functionName: 'allowance', args: [customer, vault.address] }), 0n);
    assert.equal(cli('calldata', 'revoke', '--from', customer).ok, false); // nothing left to revoke
    resumed = cliWith(postedState, 'resume', '--job', unsentPost.jobId);
    assert.equal(resumed.allowance.state, 'short');
    assert.equal(resumed.nextStep.action, 'approve');
    assert.ok(resumed.nextStep.command.includes('calldata approve --post') && resumed.nextStep.command.includes(`--salt ${unsentPost.salt}`));
    const reapprove = cliWith(postedState, ...resumed.nextStep.command.replace(/^node scripts\/floatline\.mjs /, '').match(/"[^"]*"|\S+/g).map((a) => a.replace(/^"|"$/g, '')));
    assert.equal(reapprove.jobId, unsentPost.jobId);
    assert.equal(reapprove.summary.amount.usdt, '2.00');
    ok('revoke sets the allowance to 0; resume then asks for the exact approval again, built from the same saved draft');

    // More approved than the post needs (approved outside the helper): resume says so and revokes first.
    await write(usdt, 'approve', [vault.address, u('30')], customer);
    resumed = cliWith(postedState, 'resume', '--job', unsentPost.jobId);
    assert.equal(resumed.allowance.state, 'more than needed');
    assert.equal(resumed.allowance.current.usdt, '30.00');
    assert.equal(resumed.nextStep.action, 'revoke');
    assert.ok(resumed.nextStep.text.includes('postJob reverts AllowanceNotExact and nothing moves'));
    assert.ok(resumed.approve.includes('calldata approve --post'));
    const postOver = cliWith(postedState, 'calldata', 'postJob', '--from', customer, '--price', '2', '--terms-file', postedTerms);
    assert.equal(postOver.allowance.state, 'more than needed');
    assert.ok(postOver.warning.includes('more than this job\'s price'));
    // A1 in the warning itself: the post reverts and nothing moves; it never "leaves the rest approved".
    assert.ok(postOver.warning.includes('JobVault takes a job\'s price only when its allowance is exactly the price: with this allowance postJob reverts AllowanceNotExact and nothing moves'));
    assert.ok(postOver.warning.includes('Set the allowance to exactly the price first'));
    assert.ok(postOver.warning.includes(`calldata revoke --from ${customer}`) && postOver.warning.includes('approveFirst'));
    assert.ok(!postOver.warning.includes('leave the rest approved'));
    assert.equal(postOver.simulation.error, 'AllowanceNotExact'); // JobVault itself refuses an oversized allowance
    assert.ok(postOver.simulation.hint.includes('not exactly the price'));
    await send(cli('calldata', 'approve', '--amount', '0', '--from', customer), customer);
    assert.equal(cliWith(postedState, 'resume', '--job', unsentPost.jobId).nextStep.action, 'approve');
    ok('an allowance above the price is "more than needed", not exact: postJob\'s warning says it reverts AllowanceNotExact and nothing moves (A1), resume says revoke first, and JobVault refuses it');

    // ── a created job: approve --job is exactly its price, and only while it can be funded ──
    await write(usdt, 'mint', [customer, u('10')], admin);
    const extraState = { FLOATLINE_STATE: join(dir, 'extra-state', 'jobs.json') };
    const create3 = cliWith(extraState, 'calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '2', '--terms-file', termsPath, '--from', operator);
    await send(create3, operator);
    const job3 = create3.jobId;
    const mismatch = cli('calldata', 'approve', '--job', job3, '--amount', '30');
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.error.includes('not this job\'s price'));
    assert.equal(cli('calldata', 'approve', '--job', job3, '--amount', '2').ok, true); // equal is fine
    assert.equal(cli('calldata', 'approve', '--job', job3, '--from', nobody).ok, false); // not the customer
    assert.ok(cli('calldata', 'approve', '--job', postedId).error.includes('not Created'));
    assert.ok(cli('calldata', 'approve', '--post', '--from', customer, '--price', '6', '--terms-file', postedTerms).error.includes('outside what JobVault takes'));
    assert.ok(cli('calldata', 'approve', '--post', '--from', customer, '--price', '1.5', '--terms-file', postedTerms).error.includes('outside what JobVault takes'));
    assert.ok(cli('calldata', 'approve', '--post', '--from', nobody, '--price', '2', '--terms-file', postedTerms).error.includes('no Agent ID'));
    ok('approve --job refuses an amount that is not the price, a non-customer and a job past Created; prices outside the live range are refused');

    await write(usdt, 'approve', [vault.address, u('30')], customer);
    resumed = cliWith(extraState, 'resume', '--job', job3, '--address', customer);
    assert.equal(resumed.allowance.state, 'more than needed');
    assert.equal(resumed.nextStep.action, 'revoke');
    const fundOver = cli('calldata', 'fund', '--job', job3, '--from', customer);
    assert.equal(fundOver.allowance.state, 'more than needed');
    assert.equal(fundOver.simulation.error, 'AllowanceNotExact');
    // The post warning (above) and the fund warning give the same A1 explanation.
    assert.ok(fundOver.warning.includes('JobVault takes a job\'s price only when its allowance is exactly the price: with this allowance fund reverts AllowanceNotExact and nothing moves'));
    assert.ok(resumed.nextStep.text.includes('fund reverts AllowanceNotExact and nothing moves'));
    await send(cli('calldata', 'revoke', '--from', customer), customer);
    resumed = cliWith(extraState, 'resume', '--job', job3, '--address', customer);
    assert.equal(resumed.allowance.state, 'short');
    assert.equal(resumed.nextStep.action, 'approve');
    await send(cli('calldata', 'approve', '--job', job3, '--from', customer), customer);
    resumed = cliWith(extraState, 'resume', '--job', job3, '--address', customer);
    assert.equal(resumed.allowance.state, 'exact');
    assert.equal(resumed.nextStep.action, 'fund');
    assert.equal(resumed.nextStep.revoke, undefined);
    await send(cli('calldata', 'fund', '--job', job3, '--from', customer), customer);
    ok('resume on a created job: more than the price is revoked first (fund would fail), then the exact price, then fund');

    // ── while paused: no ask or release is built; a decline still goes through ──
    await send(cli('calldata', 'requestAdvance', '--job', job3, '--amount', '1', '--from', operator), operator);
    await write(vault, 'setPaused', [true], admin);
    quote = cli('quote', '--job', job3);
    assert.equal(quote.acceptingNewJobs, false);
    assert.equal(quote.askBlocker.code, 6);
    assert.equal(quote.releaseBlocker.code, 6);
    assert.ok(quote.releaseBlocker.text.includes('paused') && quote.releaseBlocker.text.includes('Declining still works'));
    const pausedAsk = cli('calldata', 'requestAdvance', '--job', job3, '--amount', '0.5', '--from', operator);
    assert.equal(pausedAsk.error, 'ask_blocked');
    assert.ok(pausedAsk.hint.includes('paused'));
    const pausedRelease = cli('calldata', 'releaseAdvance', '--job', job3, '--ask-no', '1', '--full', '--from', customer);
    assert.equal(pausedRelease.error, 'release_blocked');
    assert.equal(pausedRelease.releaseBlocker.code, 6);
    resumed = cliWith(extraState, 'resume', '--job', job3, '--address', customer);
    assert.equal(resumed.nextStep.action, null);
    assert.equal(resumed.nextStep.option.action, 'declineAdvance');
    assert.ok(cli('calldata', 'approve', '--post', '--from', customer, '--price', '2', '--terms-file', postedTerms).error.includes('paused'));
    const pausedDecline = cli('calldata', 'declineAdvance', '--job', job3, '--ask-no', '1', '--from', customer);
    assert.equal(pausedDecline.simulation.ok, true);
    assert.ok(pausedDecline.note.includes('works while JobVault is paused'));
    await send(pausedDecline, customer);
    await write(vault, 'setPaused', [false], admin);
    quote = cli('quote', '--job', job3);
    assert.equal(quote.canAsk, true);
    assert.equal(quote.asksLeft, 2);
    ok('paused: quote names both blockers in words, no ask or release is built, resume offers only the decline, and the decline goes through');

    // ── a late claim: claiming does not move the deadline ──
    const shortArgs = ['--from', customer, '--price', '2', '--terms-file', postedTerms, '--deadline-hours', '2'];
    await send(cliWith(extraState, 'calldata', 'approve', '--post', ...shortArgs), customer);
    const shortPost = cliWith(extraState, 'calldata', 'postJob', ...shortArgs);
    await send(shortPost, customer);
    assert.ok(cliWith(extraState, 'calldata', 'approve', '--post', ...shortArgs, '--salt', shortPost.salt).error.includes('already on chain'));
    const late = cli('calldata', 'claimJob', '--job', shortPost.jobId, '--terms-file', postedTerms, '--from', claimer);
    assert.equal(late.ok, false);
    assert.equal(late.error, 'deadline_too_close');
    const shortSecondsLeft = Date.parse(shortPost.summary.deadline) / 1000 - Number((await pub.getBlock()).timestamp);
    assert.equal(late.timeToDeliver.hoursLeft, Math.floor(shortSecondsLeft / 36) / 100);
    assert.equal(late.timeToDeliver.minHours, 12);
    assert.ok(late.hint.includes('--accept-short-deadline'));
    resumed = cliWith(extraState, 'resume', '--job', shortPost.jobId, '--address', claimer);
    assert.equal(resumed.nextStep.action, null);
    assert.equal(resumed.nextStep.option.action, 'claimJob');
    assert.ok(resumed.nextStep.option.command.includes('--accept-short-deadline'));
    assert.ok(resumed.nextStep.text.includes('left to deliver'));
    assert.equal(resumed.nextStep.timeToDeliver.hoursLeft, late.timeToDeliver.hoursLeft);
    const lowered = cli('calldata', 'claimJob', '--job', shortPost.jobId, '--terms-file', postedTerms, '--min-hours', '1', '--from', claimer);
    assert.equal(lowered.ok, true);
    // A lower --min-hours moves the refusal line, but the short-deadline warning still shows.
    assert.ok(lowered.warning.includes('left to deliver') && !lowered.warning.includes('before the customer can refund') && /idle claim.*1 hour/i.test(lowered.warning), 'a short claim warning distinguishes time to deliver from the one-hour idle refund');
    const accepted = cli('calldata', 'claimJob', '--job', shortPost.jobId, '--terms-file', postedTerms, '--accept-short-deadline', '--from', claimer);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.simulation.ok, true);
    assert.ok(accepted.warning.includes('does not move the deadline'));
    assert.equal(accepted.summary.timeToDeliver.timeLeft, late.timeToDeliver.timeLeft);
    await send(accepted, claimer);
    assert.ok(cli('resume', '--job', shortPost.jobId, '--address', claimer).nextStep.text.includes('Deliver before'));
    ok('claimJob with under 12 hours left is refused unless --accept-short-deadline (or a lower --min-hours); resume says the same');

    // Once a job is posted or funded its price is in escrow, so any allowance still in place is
    // left over: resume offers to revoke it.
    await write(usdt, 'approve', [vault.address, u('5')], customer);
    resumed = cliWith(extraState, 'resume', '--job', shortPost.jobId, '--address', customer);
    assert.equal(resumed.allowance.state, 'left over');
    assert.equal(resumed.nextStep.revoke.action, 'revoke');
    await send(cli('calldata', 'revoke', '--from', customer), customer);
    assert.equal(cliWith(extraState, 'resume', '--job', shortPost.jobId, '--address', customer).nextStep.revoke, undefined);
    ok('an allowance left over after the post shows on resume with a separate revoke step');

    // In the full list, an allowance that another listed job needs exactly is not "left over".
    const create4 = cliWith(extraState, 'calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '2', '--budget', '1', '--terms-file', termsPath, '--from', operator);
    await send(create4, operator);
    await send(cli('calldata', 'approve', '--job', create4.jobId, '--from', customer), customer);
    assert.equal(cliWith(extraState, 'resume', '--job', job3, '--address', customer).nextStep.revoke.action, 'revoke'); // one job alone cannot tell
    const listed = cliWith(extraState, 'resume', '--address', customer);
    assert.equal(listed.jobs.find((r) => r.jobId === create4.jobId).nextStep.action, 'fund');
    assert.ok(listed.jobs.every((r) => r.nextStep.revoke === undefined));
    ok('resume list: an exact approval for one job is not offered for revoke on the same wallet\'s other jobs');
    await send(cli('calldata', 'revoke', '--from', customer), customer);

    // ── the credit curve from the record: an operator at the 85% cap, one near the 30% floor ──
    // Set-up moves go straight to the contract (they are not what is under test here).
    const ZERO32 = `0x${'0'.repeat(64)}`;
    const [frank, gina, ...custs] = spare;
    assert.ok(custs.length >= 19);
    for (const [i, who] of [frank, gina, ...custs.slice(0, 19)].entries()) {
      await write(registry, 'setHandle', [who, i === 0 ? 'frank' : i === 1 ? 'gina' : `c${i - 1}`], admin);
      await write(usdt, 'mint', [who, u('10')], admin);
    }
    let saltN = 0;
    const directJob = async (op, cust, price, budget = price) => {
      const salt = keccak256(toBytes(`curve-${++saltN}`));
      const deadline = (await pub.getBlock()).timestamp + 86400n;
      await write(vault, 'createJob', [salt, cust, op, u(price), u(budget), keccak256(toBytes('terms')), deadline], op);
      const id = await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [op, salt] });
      await write(usdt, 'approve', [vault.address, u(price)], cust);
      await write(vault, 'fund', [id], cust);
      return id;
    };
    const releaseOn = async (id, op, cust, amount) => {
      await write(vault, 'requestAdvance', [id, u(amount), ZERO32], op);
      await write(vault, 'releaseAdvance', [id, 1, u(amount), ZERO32], cust);
    };
    const creditedJob = async (op, cust) => {
      const id = await directJob(op, cust, '2');
      await releaseOn(id, op, cust, '1');
      await write(vault, 'startWork', [id], op);
      await write(vault, 'submitDelivery', [id, keccak256(toBytes(`work-${id}`))], op);
      await write(vault, 'acceptDelivery', [id], cust);
    };
    // frank: seven credits from seven customers puts its rate at the 85% cap.
    for (const c of custs.slice(0, 7)) await creditedJob(frank, c);
    credit = cli('credit', '--address', frank);
    assert.equal(credit.advanceRate, '85.00%');
    assert.equal(credit.limit.usdt, '5.30');
    assert.equal(credit.ifCredited.rate, '85.00%');
    assert.equal(credit.ifCredited.limit.usdt, '5.80');
    assert.equal(credit.ifCredited.text, 'its rate stays at 85.00%, the cap, and its limit goes from 5.30 to 5.80 USDT');
    assert.equal(credit.ifPenalty.text, 'its rate goes from 85.00% to 70.00%');
    const c8 = custs[7];
    const job8 = await directJob(frank, c8, '3');
    const ask8 = cli('calldata', 'requestAdvance', '--job', job8, '--amount', '2', '--from', frank);
    assert.equal(ask8.simulation.ok, true);
    assert.ok(ask8.summary.creditLine.includes('this job credits your Agent ID: your rate stays at 85.00%, the cap, and your limit goes from 5.30 to 5.80 USDT'));
    assert.ok(ask8.summary.creditLine.includes('If a release of 1 USDT or more is written off, your rate goes from 85.00% to 70.00%'));
    assert.ok(!ask8.summary.creditLine.includes('+5') && !ask8.summary.creditLine.includes('15 points'));
    await send(ask8, frank);
    const rel8 = cli('calldata', 'releaseAdvance', '--job', job8, '--ask-no', '1', '--full', '--from', c8);
    assert.equal(rel8.simulation.ok, true);
    assert.ok(rel8.summary.creditLine.includes('this job credits their Agent ID: their rate stays at 85.00%, the cap, and their limit goes from 5.30 to 5.80 USDT'));
    assert.ok(rel8.summary.creditLine.includes('If it is written off, their rate goes from 85.00% to 70.00%'));
    await send(rel8, c8);
    ok('at the 85% cap: the ask and release summaries say a credit leaves the rate at 85.00% (limit 5.30 to 5.80) and a penalty takes it to 70.00%');

    // ── after delivery: the real exits, not the walk-away line ──
    const deliver8 = join(dir, 'job8.md');
    writeFileSync(deliver8, '# job 8\n');
    await write(vault, 'startWork', [job8], frank);
    await send(cli('calldata', 'submitDelivery', '--job', job8, '--file', deliver8, '--from', frank), frank);
    neg = cli('negotiation', '--job', job8);
    assert.equal(neg.status, 'Delivered');
    assert.equal(neg.ifWalkAway, null);
    assert.equal(neg.afterDelivery.disputed, false);
    assert.deepEqual(neg.afterDelivery.exits.map((e) => e.action), ['acceptDelivery', 'dispute', 'finalizeDelivery', 'refund']);
    assert.ok(neg.afterDelivery.line.startsWith('Delivered: the customer can no longer refund this job. The customer accepts (it pays the operator the 1.00 USDT still in escrow) or disputes before'));
    assert.ok(neg.afterDelivery.line.includes('If the customer stays silent until then, the operator can finalize'));
    assert.ok(neg.afterDelivery.line.includes('A timely dispute holds the 1.00 USDT in escrow until the customer accepts, the operator refunds, or the team\'s Safe rules; there is no deadline for a ruling'));
    assert.ok(!JSON.stringify(neg).includes('If the operator walks away now'));
    job = cli('job', '--job', job8);
    assert.equal(job.nextSteps[0], job.afterDelivery.line);
    resumed = cli('resume', '--job', job8, '--address', c8);
    assert.equal(resumed.nextStep.action, 'acceptDelivery');
    assert.equal(resumed.nextStep.option.action, 'dispute');
    assert.ok(resumed.nextStep.option.text.includes('A dispute holds the 1.00 USDT in escrow until the customer accepts, the operator refunds, or the team\'s Safe rules'));
    assert.ok(resumed.nextStep.text.includes('the customer can no longer refund this job'));
    assert.ok(!resumed.nextStep.text.includes('If they do not deliver'));
    resumed = cli('resume', '--job', job8, '--address', frank);
    assert.equal(resumed.nextStep.action, null);
    assert.ok(resumed.nextStep.text.startsWith('Waiting for the customer to accept. If they stay silent, finalize after'));
    ok('delivered: negotiation drops the walk-away line for the real exits (accept, dispute within 3 days, finalize after 3 silent days, a dispute holds the escrow)');

    await send(cli('calldata', 'dispute', '--job', job8, '--from', c8), c8);
    neg = cli('negotiation', '--job', job8);
    assert.equal(neg.ifWalkAway, null);
    assert.equal(neg.afterDelivery.disputed, true);
    assert.deepEqual(neg.afterDelivery.exits.map((e) => e.action), ['acceptDelivery', 'refund', 'resolveDispute']);
    assert.ok(neg.afterDelivery.line.startsWith('Disputed: the 1.00 USDT still in escrow is held until the customer accepts (which withdraws the dispute'));
    assert.ok(neg.afterDelivery.line.includes('the operator refunds (it sends the 1.00 USDT still in escrow back to the customer, and the 2.00 USDT released early is written off against the operator\'s Agent ID'));
    assert.ok(neg.afterDelivery.line.includes('there is no deadline for a ruling'));
    resumed = cli('resume', '--job', job8, '--address', frank);
    assert.equal(resumed.nextStep.action, null);
    assert.equal(resumed.nextStep.option.action, 'refund');
    assert.ok(resumed.nextStep.option.command.includes(`calldata refund --job ${job8} --from ${frank}`));
    assert.ok(resumed.nextStep.text.includes('The operator may refund at any time.'));
    resumed = cli('resume', '--job', job8, '--address', c8);
    assert.equal(resumed.nextStep.action, null);
    assert.equal(resumed.nextStep.option.action, 'acceptDelivery');
    assert.ok(resumed.nextStep.text.startsWith('Disputed:'));
    const refund8 = cli('calldata', 'refund', '--job', job8, '--from', frank);
    assert.equal(refund8.simulation.ok, true);
    assert.ok(refund8.warning.includes('it counts as a penalty: its rate goes from 85.00% to 70.00%'));
    assert.deepEqual(refund8.summary.operatorRate, { now: '85.00%', after: '70.00%' });
    const c8Before = await balance(c8);
    await send(refund8, frank);
    assert.equal((await balance(c8)) - c8Before, u('1'));
    credit = cli('credit', '--address', frank);
    assert.equal(credit.advanceRate, '70.00%');
    // A4: growth is already at the cap, so another credit leaves the penalised rate where it is.
    assert.equal(credit.ifCredited.rate, '70.00%');
    assert.ok(credit.ifCredited.text.startsWith('its rate stays at 70.00%: credits count only up to the 85.00% cap, and the penalties come off after that cap'));
    assert.equal(credit.ifPenalty.rate, '55.00%');
    ok('disputed: the operator\'s resume offers its permitted refund; the refund\'s warning computes 85.00% to 70.00%, and after it a credit would leave 70.00% (A4)');

    // gina: one credit, then one 1.00 write-off: 40%, headroom 1.30. One more penalty hits the floor.
    const [g1c, g2c, g3c] = custs;
    await creditedJob(gina, g1c);
    const g2 = await directJob(gina, g2c, '2');
    await releaseOn(g2, gina, g2c, '1');
    await write(vault, 'refund', [g2], gina);
    credit = cli('credit', '--address', gina);
    assert.equal(credit.advanceRate, '40.00%');
    assert.equal(credit.headroom.usdt, '1.30');
    assert.equal(credit.ifPenalty.text, 'its rate goes from 40.00% to 30.00%, the floor');
    assert.equal(credit.ifCredited.text, 'its rate goes from 40.00% to 45.00%, and its limit goes from 2.30 to 2.80 USDT');
    const g3 = await directJob(gina, g3c, '3');
    const askG3 = cli('calldata', 'requestAdvance', '--job', g3, '--amount', '1', '--from', gina);
    assert.ok(askG3.summary.creditLine.includes('your rate goes from 40.00% to 45.00%, and your limit goes from 2.30 to 2.80 USDT'));
    assert.ok(askG3.summary.creditLine.includes('your rate goes from 40.00% to 30.00%, the floor'));
    await send(askG3, gina);
    const relG3 = cli('calldata', 'releaseAdvance', '--job', g3, '--ask-no', '1', '--full', '--from', g3c);
    assert.ok(relG3.summary.creditLine.includes('their rate goes from 40.00% to 45.00%'));
    assert.ok(relG3.summary.creditLine.includes('If it is written off, their rate goes from 40.00% to 30.00%, the floor'));
    await send(relG3, g3c);
    const refundG3 = cli('calldata', 'refund', '--job', g3, '--from', gina);
    assert.ok(refundG3.warning.includes('its rate goes from 40.00% to 30.00%, the floor'));
    await send(refundG3, gina);
    credit = cli('credit', '--address', gina);
    assert.equal(credit.advanceRate, '30.00%');
    assert.equal(credit.ifPenalty.text, 'its rate stays at 30.00%, the floor');
    assert.ok(credit.ifCredited.text.startsWith('its rate stays at 30.00%, the floor: the penalties still outweigh the credits'));
    ok('near the 30% floor: a penalty is said as 40.00% to 30.00% (not 25.00%), then "stays at 30.00%"; a credit there leaves the rate at the floor');

    // frank again: nine more credits (16 in all) take the limit to 9.80; the next one stops at 10.
    for (const c of custs.slice(7, 16)) await creditedJob(frank, c);
    credit = cli('credit', '--address', frank);
    assert.equal(credit.creditedRepayments, 16);
    assert.equal(credit.limit.usdt, '9.80');
    assert.equal(credit.ifCredited.text, 'its rate stays at 70.00%: credits count only up to the 85.00% cap, and the penalties come off after that cap, and its limit goes from 9.80 to 10.00 USDT');
    await creditedJob(frank, custs[16]);
    credit = cli('credit', '--address', frank);
    assert.equal(credit.limit.usdt, '10.00');
    assert.equal(credit.ifCredited.limit.usdt, '10.00');
    assert.ok(credit.ifCredited.text.endsWith('and its limit stays at 10.00 USDT, the ceiling'));
    const jobCeil = await directJob(frank, custs[17], '3');
    const askCeil = cli('calldata', 'requestAdvance', '--job', jobCeil, '--amount', '1', '--from', frank);
    assert.equal(askCeil.simulation.ok, true);
    assert.ok(askCeil.summary.creditLine.includes('this job credits your Agent ID: your rate stays at 70.00%: credits count only up to the 85.00% cap, and the penalties come off after that cap, and your limit stays at 10.00 USDT, the ceiling'));
    assert.ok(askCeil.summary.creditLine.includes('your rate goes from 70.00% to 55.00%'));
    ok('at the 10 USDT limit ceiling: a credit is said to leave the limit at 10.00 (9.80 to 10.00 just before), and with a penalty past the 85% cap the rate stays at 70.00% (A4)');

    // ── last, because it moves the chain's clock: a release under 12 hours before the deadline,
    //    then the operator walks away and the customer refunds after the deadline ──
    const walkState = { FLOATLINE_STATE: join(dir, 'walk-state', 'jobs.json') };
    const createW = cliWith(walkState, 'calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--deadline-hours', '2', '--from', operator);
    await send(createW, operator);
    const jobW = createW.jobId;
    await send(cli('calldata', 'approve', '--job', jobW, '--from', customer), customer);
    await send(cli('calldata', 'fund', '--job', jobW, '--from', customer), customer);
    const askW = cli('calldata', 'requestAdvance', '--job', jobW, '--amount', '1.2', '--from', operator);
    // The deadline is 2 hours after the wall clock at createJob. Usually a second or more has
    // passed by now ("1h 59m"); on a fast machine the ask is built in the same second ("2h 0m").
    assert.match(askW.warning, /^Only (1h \d+m|2h 0m) left before the deadline/);
    await send(askW, operator);
    // A second job with an ask open while jobW's release is decided: the release on jobW uses the
    // same Agent ID's headroom, so jobS's cap falls below its open ask.
    const createS = cli('calldata', 'createJob', '--operator', operator, '--customer', customer, '--price', '2', '--terms-file', termsPath, '--deadline-hours', '2');
    await send(createS, operator);
    const jobS = createS.jobId;
    await send(cli('calldata', 'approve', '--job', jobS), customer);
    await send(cli('calldata', 'fund', '--job', jobS), customer);
    await send(cli('calldata', 'requestAdvance', '--job', jobS, '--amount', '1', '--from', operator), operator);
    quote = cli('quote', '--job', jobS);
    assert.equal(quote.cap.usdt, '1.10'); // 55% of 2.00, headroom 1.70
    assert.equal(quote.canReleaseAll, true);
    const releaseW = cli('calldata', 'releaseAdvance', '--job', jobW, '--ask-no', '1', '--full', '--from', customer);
    assert.ok(releaseW.warning.includes('Releasing does not move it'));
    assert.ok(releaseW.warning.includes('you can refund only 1.80 USDT, and 1.20 USDT is written off'));
    await send(releaseW, customer);

    // Headroom 1.70 - 1.20 = 0.50 now caps jobS below its 1.00 ask: no "release all".
    quote = cli('quote', '--job', jobS);
    assert.equal(quote.limitedBy, 'headroom');
    assert.equal(quote.canRelease, true);
    assert.equal(quote.canReleaseAll, false);
    assert.equal(quote.canDecline, true);
    assert.equal(quote.releaseRange.min.show, '0.25');
    assert.equal(quote.releaseRange.max.show, '0.50');
    assert.equal(quote.releaseRange.all, false);
    assert.ok(quote.releaseRange.text.includes('cannot be released in full now') && quote.releaseRange.text.includes('up to 0.50 USDT, from 0.25'));
    neg = cli('negotiation', '--job', jobS);
    assert.deepEqual(neg.choices.map((c) => c.choice), ['release up to the cap', 'decline']);
    assert.equal(neg.choices[0].range.min.show, '0.25');
    assert.equal(neg.choices[0].range.max.show, '0.50');
    assert.ok(neg.choices[0].command.includes('--amount') && !neg.choices[0].command.includes('--full'));
    assert.ok(neg.choicesNote.includes('release up to 0.50 USDT (from 0.25'));
    resumed = cli('resume', '--job', jobS, '--address', customer);
    assert.equal(resumed.nextStep.action, 'answerAsk');
    assert.deepEqual(resumed.nextStep.choices.map((c) => c.choice), ['release up to the cap', 'decline']);
    assert.ok(resumed.nextStep.text.includes('release up to 0.50 USDT'));
    assert.ok(cli('job', '--job', jobS).nextSteps.some((s) => s.includes('release up to 0.50 USDT')));
    const fullS = cli('calldata', 'releaseAdvance', '--job', jobS, '--ask-no', '1', '--full', '--from', customer);
    assert.equal(fullS.error, 'over_cap');
    assert.ok(fullS.hint.startsWith('The whole ask (1.00 USDT) cannot be released now') && fullS.hint.includes('Release up to 0.50 USDT'));
    assert.equal(cli('calldata', 'releaseAdvance', '--job', jobS, '--ask-no', '1', '--amount', '0.5', '--from', customer).simulation.ok, true);
    ok('the cap fell below the open ask (headroom used by another release): quote, negotiation and resume offer "release up to 0.50" (from 0.25), never "release all"');
    await send(cli('calldata', 'startWork', '--job', jobW, '--from', operator), operator);
    resumed = cliWith(walkState, 'resume', '--job', jobW);
    assert.ok(resumed.nextStep.text.includes('1.20 USDT of the price was released to you early: deliver before the deadline'));
    ok('a release with under 12 hours to the deadline: both the ask and the release carry the deadline warning');

    await pub.request({ method: 'evm_increaseTime', params: [3 * 3600] });
    await pub.request({ method: 'evm_mine', params: [] });
    const lateDelivery = cli('calldata', 'submitDelivery', '--job', jobW, '--file', deliverable, '--from', operator);
    assert.equal(lateDelivery.simulation.error, 'JobDeadlinePassed');
    assert.ok(lateDelivery.simulation.hint.includes('can now only be refunded'));
    const refundW = cli('calldata', 'refund', '--job', jobW, '--from', customer);
    assert.equal(refundW.simulation.ok, true);
    assert.ok(refundW.warning.includes('only what is still in escrow (1.80 USDT)'));
    assert.ok(refundW.warning.includes('it counts as a penalty: its rate goes from 55.00% to 40.00%'));
    const custBeforeW = await balance(customer);
    const refundWTx = cli('tx', '--hash', (await send(refundW, customer)).transactionHash);
    assert.equal((await balance(customer)) - custBeforeW, u('1.8'));
    assert.equal(refundWTx.events.find((e) => e.event === 'AdvanceWrittenOff').args.penalty, true);
    credit = cli('credit', '--address', operator);
    assert.equal(credit.advanceRate, '40.00%'); // 55 - 15
    assert.equal(credit.writeOffs, 2);
    assert.equal(credit.penalties, 1);
    assert.equal(credit.lostPrincipal.usdt, '1.80');
    assert.equal(cli('credit', '--address', customer).asCustomer.writtenOff.usdt, '1.80');
    assert.equal(cliWith(walkState, 'resume', '--job', jobW).nextStep.text, 'This job is finished (Refunded). Nothing to do.');
    ok('after the deadline no delivery is taken; the customer refunds 1.80, and the 1.20 release is written off: the rate goes from 55.00% to 40.00%');

    // jobS is past its deadline with ask #1 still open: no release, but the decline is still offered.
    quote = cli('quote', '--job', jobS);
    assert.equal(quote.releaseBlocker.code, 3);
    assert.equal(quote.canDecline, true);
    assert.ok(quote.declineText.includes('can be declined'));
    neg = cli('negotiation', '--job', jobS);
    assert.equal(neg.negotiation.status, 'Lapsed');
    assert.deepEqual(neg.choices.map((c) => c.choice), ['decline']);
    assert.ok(neg.choicesNote.includes('Declining is still possible'));
    resumed = cli('resume', '--job', jobS, '--address', customer);
    assert.equal(resumed.nextStep.option.action, 'refund');
    assert.deepEqual(resumed.nextStep.choices.map((c) => c.choice), ['decline']);
    assert.ok(resumed.nextStep.choices[0].command.includes(`calldata declineAdvance --job ${jobS} --ask-no 1`));
    assert.ok(resumed.nextStep.text.includes('it can no longer be released, but it can still be declined'));
    assert.ok(cli('job', '--job', jobS).nextSteps.some((s) => s.includes('it can still be declined')));
    const lateDecline = cli('calldata', 'declineAdvance', '--job', jobS, '--ask-no', '1', '--from', customer);
    assert.equal(lateDecline.simulation.ok, true);
    await send(lateDecline, customer);
    await send(cli('calldata', 'refund', '--job', jobS, '--from', customer), customer);
    ok('after the deadline an open ask is offered for decline (quote, negotiation, resume, job), and the decline goes through');

    // ── round 2: the operator withdraws its open ask (A16); the customer refunds a claim left
    //    idle (A15). This moves the chain's clock again, so it runs last. ──
    const [hank, ivy, jules] = custs.slice(19, 22);
    for (const [who, name] of [[hank, 'hank'], [ivy, 'ivy'], [jules, 'jules']]) await write(registry, 'setHandle', [who, name], admin);
    await write(usdt, 'mint', [customer, u('30')], admin);
    const setChainTime = async (t) => {
      await pub.request({ method: 'evm_setNextBlockTimestamp', params: [Number(t)] });
      await pub.request({ method: 'evm_mine', params: [] });
    };
    const isoOf = (sec) => new Date(Number(sec) * 1000).toISOString();
    const readVault = (functionName, args = []) => pub.readContract({ address: vault.address, abi: vault.abi, functionName, args });
    const r2 = { FLOATLINE_STATE: join(dir, 'round2-state', 'jobs.json') };

    const createH = cliWith(r2, 'calldata', 'createJob', '--operator', hank, '--customer', customer, '--price', '3', '--terms-file', termsPath, '--deadline-hours', '48', '--from', hank);
    await send(createH, hank);
    const jobH = createH.jobId;
    await send(cli('calldata', 'approve', '--job', jobH, '--from', customer), customer);
    await send(cli('calldata', 'fund', '--job', jobH, '--from', customer), customer);
    assert.ok(cli('calldata', 'withdrawAsk', '--job', jobH, '--from', hank).error.startsWith('usage: calldata withdrawAsk'));
    assert.ok(cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1').error.startsWith('usage: calldata withdrawAsk'));
    const noOpen = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1', '--from', hank);
    assert.equal(noOpen.ok, false);
    assert.equal(noOpen.error, 'no_open_ask');
    assert.equal(noOpen.data, undefined);
    assert.ok(noOpen.hint.includes('no ask was made yet'));
    ok('withdrawAsk needs --ask-no and --from; with no ask open it is refused (no_open_ask) before any calldata');

    await send(cli('calldata', 'requestAdvance', '--job', jobH, '--amount', '0.999', '--from', hank), hank);
    quote = cli('quote', '--job', jobH);
    assert.equal(quote.canWithdraw, true);
    assert.ok(quote.withdrawText.startsWith('The operator can withdraw ask #1 for 0.999 USDT'));
    neg = cli('negotiation', '--job', jobH);
    assert.equal(neg.withdraw.action, 'withdrawAsk');
    assert.equal(neg.withdraw.command, `node scripts/floatline.mjs calldata withdrawAsk --job ${jobH} --ask-no 1 --from ${hank}`);
    resumed = cli('resume', '--job', jobH, '--address', hank);
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.equal(resumed.nextStep.withdraw.action, 'withdrawAsk');
    assert.ok(resumed.nextStep.withdraw.text.startsWith('Withdraw ask #1, only if the user decides to'));
    assert.ok(resumed.nextStep.withdraw.command.includes(`calldata withdrawAsk --job ${jobH} --ask-no 1 --from ${hank}`));
    assert.ok(resumed.nextStep.text.includes('The user may withdraw it instead (withdraw)'));
    assert.equal(cli('resume', '--job', jobH, '--address', customer).nextStep.withdraw, undefined);
    assert.ok(cli('job', '--job', jobH).nextSteps.some((s) => s.startsWith('The operator can withdraw ask #1 for 0.999 USDT')));
    ok('while ask #1 is open, quote, negotiation, resume and job offer the operator "withdraw ask #1"; the customer is not offered it');

    const byCustomer = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1', '--from', customer);
    assert.equal(byCustomer.ok, false);
    assert.equal(byCustomer.error, 'not_operator');
    assert.equal(byCustomer.data, undefined);
    assert.ok(byCustomer.hint.includes('answer the ask instead'));
    assert.equal(cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1', '--from', nobody).error, 'not_operator');
    const staleW = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '2', '--from', hank);
    assert.equal(staleW.ok, false);
    assert.equal(staleW.error, 'stale_ask');
    assert.equal(staleW.data, undefined);
    assert.equal(staleW.currentAsk.askNo, 1);
    assert.ok(staleW.hint.includes('Take a fresh look'));
    ok('withdrawAsk by the customer or a stranger is refused (not_operator), and a wrong ask number (stale_ask, take a fresh look), before any calldata');

    const escrowBefore = await readVault('totalEscrowed');
    const hankBefore = await balance(hank);
    const wd1 = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1', '--from', hank);
    assert.equal(wd1.ok, true);
    assert.equal(wd1.simulation.ok, true);
    assert.ok(wd1.bawPreview.includes(`--from ${hank} --to ${vault.address} --value 0 --inputData 0x`));
    assert.equal(wd1.summary.amount.show, '0.999');
    assert.equal(wd1.summary.exactAmount, '0.999');
    assert.equal(wd1.summary.movesMoney, false);
    assert.equal(wd1.summary.asksUsed, 1);
    assert.equal(wd1.summary.asksLeft, 2);
    assert.equal(wd1.summary.canAskAgain, true);
    assert.ok(wd1.summary.text.startsWith(`You are withdrawing your ask #1 for exactly 0.999 USDT on job ${jobH}. Nothing moves`));
    assert.ok(wd1.summary.text.includes('The withdrawn ask still uses one of the 3 asks on this job: 1 of 3 used, 2 left.'));
    const wd1Tx = cli('tx', '--hash', (await send(wd1, hank)).transactionHash);
    assert.deepEqual(wd1Tx.usdtTransfersInOrder, []);
    const wEvent = wd1Tx.events.find((e) => e.event === 'AdvanceWithdrawn');
    assert.equal(wEvent.args.askNo, 1);
    assert.equal(wEvent.args.amount, u('0.999').toString());
    assert.equal(await readVault('totalEscrowed'), escrowBefore);
    assert.equal(await balance(hank), hankBefore);
    ok('withdrawAsk #1: the summary gives the exact 0.999 withdrawn, says nothing moves and that it still uses one of the 3 asks (2 left); no USDT moves');

    quote = cli('quote', '--job', jobH);
    assert.equal(quote.advanceStatus, 'Withdrawn');
    assert.equal(quote.releaseBlocker.code, 8);
    assert.equal(quote.canWithdraw, false);
    assert.equal(quote.canDecline, false);
    assert.equal(quote.asks, 1);
    assert.equal(quote.asksLeft, 2);
    assert.equal(quote.asksUsedText, '1 of 3 asks used (a withdrawn or replaced ask still counts); 2 left.');
    assert.equal(quote.lastClosed.move, 'withdrawn');
    assert.ok(quote.lastClosed.text.startsWith('Ask #1 for 0.999 USDT was withdrawn by the operator'));
    neg = cli('negotiation', '--job', jobH);
    assert.equal(neg.negotiation.status, 'Withdrawn');
    assert.equal(neg.negotiation.asksUsedText, '1 of 3 asks used, 1 of them withdrawn (a withdrawn or replaced ask still counts); 2 left.');
    const wEntry = neg.thread.find((t) => t.kind === 'withdraw');
    assert.equal(wEntry.label, 'Withdrew ask #1');
    assert.equal(wEntry.role, 'operator');
    assert.equal(wEntry.amount.show, '0.999');
    assert.equal(neg.thread.find((t) => t.kind === 'ask').outcome, 'withdrawn');
    assert.equal(neg.withdraw, undefined);
    assert.equal(neg.choices, undefined);
    assert.ok(cli('job', '--job', jobH).nextSteps.some((s) => s.startsWith('Ask #1 for 0.999 USDT was withdrawn by the operator')));
    resumed = cli('resume', '--job', jobH, '--address', hank);
    assert.equal(resumed.nextStep.withdraw, undefined);
    assert.ok(resumed.nextStep.option.text.startsWith('You withdrew the last ask (#1); it still counts.'));
    assert.ok(resumed.nextStep.option.text.includes('2 ask(s) left'));
    assert.equal(cli('calldata', 'releaseAdvance', '--job', jobH, '--ask-no', '1', '--full', '--from', customer).error, 'no_open_ask');
    assert.equal(cli('calldata', 'declineAdvance', '--job', jobH, '--ask-no', '1', '--from', customer).error, 'no_open_ask');
    const wdAgain = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1', '--from', hank);
    assert.equal(wdAgain.error, 'no_open_ask');
    assert.ok(wdAgain.hint.includes('already declined or withdrawn'));
    ok('after the withdrawal, quote, negotiation, job and resume show it as the operator\'s move and count it in the asks used (1 of 3); it can no longer be released, declined or withdrawn');

    const ask2H = cli('calldata', 'requestAdvance', '--job', jobH, '--amount', '1', '--from', hank);
    assert.equal(ask2H.summary.askNo, 2);
    assert.equal(ask2H.summary.asksLeftAfter, 1);
    await send(ask2H, hank);
    assert.ok(cli('resume', '--job', jobH, '--address', hank).nextStep.withdraw.command.includes('--ask-no 2'));
    resumed = cli('resume', '--job', jobH, '--address', customer);
    assert.equal(resumed.nextStep.action, 'answerAsk');
    assert.ok(resumed.nextStep.choices[0].command.includes('--ask-no 2 --full'));
    assert.equal(cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '1', '--from', hank).error, 'stale_ask');
    const wd2 = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '2', '--from', hank);
    assert.ok(wd2.summary.text.includes('2 of 3 used, 1 left.'));
    await send(wd2, hank);
    const ask3H = cli('calldata', 'requestAdvance', '--job', jobH, '--amount', '1', '--from', hank);
    assert.equal(ask3H.summary.askNo, 3);
    assert.ok(ask3H.warning.includes('This is the last ask on this job (3 of 3)'));
    await send(ask3H, hank);
    const wd3 = cli('calldata', 'withdrawAsk', '--job', jobH, '--ask-no', '3', '--from', hank);
    assert.equal(wd3.summary.asksLeft, 0);
    assert.equal(wd3.summary.canAskAgain, false);
    assert.ok(wd3.summary.text.includes('3 of 3 used, 0 left. That was the last of the 3 asks: no new ask is possible on this job.'));
    await send(wd3, hank);
    quote = cli('quote', '--job', jobH);
    assert.equal(quote.askBlocker.code, 5);
    assert.equal(quote.asksLeft, 0);
    assert.equal(cli('calldata', 'requestAdvance', '--job', jobH, '--amount', '0.5', '--from', hank).error, 'ask_blocked');
    neg = cli('negotiation', '--job', jobH);
    assert.deepEqual(
      neg.thread.filter((t) => t.kind === 'ask' || t.kind === 'withdraw').map((t) => t.label),
      ['Ask #1', 'Withdrew ask #1', 'Ask #2', 'Withdrew ask #2', 'Ask #3', 'Withdrew ask #3'],
    );
    assert.ok(neg.negotiation.asksUsedText.startsWith('3 of 3 asks used, 3 of them withdrawn'));
    assert.equal(cli('resume', '--job', jobH, '--address', hank).nextStep.option, undefined);
    ok('re-asking after a withdrawal makes ask #2 (1 left after it); three withdrawn asks use up all 3: no fourth ask, and the thread shows each withdrawal');

    const tooEarly = cli('calldata', 'refund', '--job', jobH, '--from', customer);
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.error, 'before_deadline');
    assert.equal(tooEarly.data, undefined);
    assert.equal(tooEarly.deadline, isoOf((await readVault('getJob', [jobH])).deadline));
    assert.equal(tooEarly.possibleAt, tooEarly.deadline, 'a direct job refund refusal reports the deadline as possibleAt');
    assert.ok(tooEarly.hint.includes('at or after its deadline') && tooEarly.hint.includes('dispute it within the 3-day review'), 'a direct job permits a timeout refund at the deadline');
    const jobE = await directJob(hank, customer, '2');
    await write(vault, 'requestAdvance', [jobE, u('0.5'), ZERO32], hank);
    await write(vault, 'startWork', [jobE], hank);
    await write(vault, 'submitDelivery', [jobE, keccak256(toBytes('work-E'))], hank);
    const lapsedW = cli('calldata', 'withdrawAsk', '--job', jobE, '--ask-no', '1', '--from', hank);
    assert.equal(lapsedW.error, 'not_withdrawable');
    assert.equal(lapsedW.data, undefined);
    assert.ok(lapsedW.hint.includes('The job is Delivered') && lapsedW.hint.includes('lapsed at delivery'));
    assert.equal(cli('quote', '--job', jobE).canWithdraw, false);
    ok('a customer refund before the deadline of a created job is refused with what is left to do; withdrawAsk on a delivered job (its ask lapsed) is refused');

    // A15: a posted job claimed and left idle. The post advises a short deadline first.
    const idleArgs = ['--from', customer, '--price', '3', '--terms-file', postedTerms, '--deadline-hours', '48'];
    const approveIdle = cliWith(r2, 'calldata', 'approve', '--post', ...idleArgs);
    assert.ok(approveIdle.summary.deadlineAdvice.startsWith('Choose a short deadline'));
    await send(approveIdle, customer);
    const postIdle = cliWith(r2, 'calldata', 'postJob', ...idleArgs);
    const advice = postIdle.summary.deadlineAdvice;
    assert.ok(advice.startsWith('Choose a short deadline, no longer than the work needs.'));
    assert.ok(advice.includes('an operator that claims this job and starts work straight after claiming keeps the escrow locked until the deadline (here 48 hours after posting), even if it never delivers'));
    assert.equal(advice, approveIdle.summary.deadlineAdvice);
    assert.ok(advice.includes('more than 1 hour before the deadline') && advice.includes('nothing was released'), 'posting advice qualifies when an idle claim allows an earlier full refund');
    assert.ok(advice.includes('within the 3-day review after delivery'));
    await send(postIdle, customer);
    const P1 = postIdle.jobId;
    ok('approve --post and postJob advise a short deadline and say why: an operator that starts work straight after claiming keeps the escrow until the deadline');

    const claimIdle = cli('calldata', 'claimJob', '--job', P1, '--terms-file', postedTerms, '--from', ivy);
    assert.ok(claimIdle.summary.startWork.startsWith('Call startWork within 1 hour of claiming'));
    await send(claimIdle, ivy);
    const claimedAt1 = await readVault('claimedAt', [P1]);
    const opens1 = isoOf(claimedAt1 + 3600n);
    assert.equal(cli('job', '--job', P1).claimedAt, isoOf(claimedAt1));
    let idleRefund = cli('calldata', 'refund', '--job', P1, '--from', customer);
    assert.equal(idleRefund.ok, false);
    assert.equal(idleRefund.error, 'idle_claim_not_yet');
    assert.equal(idleRefund.data, undefined);
    assert.equal(idleRefund.possibleAt, opens1);
    assert.equal(idleRefund.claimedAt, isoOf(claimedAt1));
    assert.ok(idleRefund.hint.includes(`the idle-claim refund opens at ${opens1}`));
    resumed = cli('resume', '--job', P1, '--address', customer);
    assert.equal(resumed.nextStep.action, null);
    assert.equal(resumed.nextStep.option, undefined);
    assert.equal(resumed.nextStep.idleClaim.possible, false);
    assert.equal(resumed.nextStep.idleClaim.possibleAt, opens1);
    assert.ok(resumed.nextStep.text.includes(`If it has not started work and nothing is released by ${opens1}`));
    resumed = cli('resume', '--job', P1, '--address', ivy);
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.ok(resumed.nextStep.text.includes(`If the user is doing this job, start before ${opens1}`));
    assert.ok(cli('job', '--job', P1).nextSteps.some((s) => s.startsWith('Customer: The operator claimed this posted job at') && s.includes(opens1)));
    assert.equal(cli('negotiation', '--job', P1).idleClaim.possibleAt, opens1);
    await setChainTime(claimedAt1 + 3599n);
    idleRefund = cli('calldata', 'refund', '--job', P1, '--from', customer);
    assert.equal(idleRefund.error, 'idle_claim_not_yet');
    assert.equal(idleRefund.possibleAt, opens1);
    assert.equal(idleRefund.secondsLeft, 1);
    assert.equal(idleRefund.timeLeft, '1s');
    ok('idle-claim refund before the hour (right after the claim, and 1 second before): refused with the exact time it opens; resume, job and negotiation show the countdown');

    await setChainTime(claimedAt1 + 3600n);
    resumed = cli('resume', '--job', P1, '--address', customer);
    assert.equal(resumed.nextStep.idleClaim.possible, true);
    assert.equal(resumed.nextStep.option.action, 'refund');
    assert.ok(resumed.nextStep.option.command.includes(`calldata refund --job ${P1} --from ${customer}`));
    assert.ok(cli('job', '--job', P1).nextSteps.some((s) => s.includes('The customer may refund it now')));
    assert.ok(cli('resume', '--job', P1, '--address', ivy).nextStep.text.includes('the customer can refund the full price (the idle-claim refund)'));
    idleRefund = cli('calldata', 'refund', '--job', P1, '--from', customer);
    assert.equal(idleRefund.ok, true);
    assert.equal(idleRefund.simulation.ok, true);
    assert.equal(idleRefund.summary.kind, 'idle claim refund');
    assert.equal(idleRefund.summary.customerGetsBack.usdt, '3.00');
    assert.ok(idleRefund.summary.text.includes('JobVault sends the full 3.00 USDT back to you, frees the operator\'s claim slot and writes nothing off'));
    assert.equal(idleRefund.warning, undefined);
    assert.ok(idleRefund.note.includes('executes before the deadline') && idleRefund.note.includes('at or after the deadline'), 'the pending refund note distinguishes execution before and at the deadline');
    // Keep the built calldata and let startWork confirm ahead of it.
    const beforeStart = await pub.request({ method: 'evm_snapshot' });
    await write(vault, 'startWork', [P1], ivy);
    const pendingRefund = { account: customer, to: idleRefund.to, data: idleRefund.data };
    const deadline1 = (await readVault('getJob', [P1])).deadline;
    await setChainTime(deadline1 - 1n);
    await assert.rejects(pub.call(pendingRefund));
    await setChainTime(deadline1);
    await pub.call(pendingRefund);
    await send(idleRefund, customer);
    assert.equal(cli('job', '--job', P1).status, 'Refunded');
    await pub.request({ method: 'evm_revert', params: [beforeStart] });
    const custBeforeIdle = await balance(customer);
    const idleTx = cli('tx', '--hash', (await send(idleRefund, customer)).transactionHash);
    assert.equal((await balance(customer)) - custBeforeIdle, u('3'));
    assert.deepEqual(idleTx.usdtTransfersInOrder.map((t) => [t.from, t.to, t.amount]), [['JobVault', customer, '3.00']]);
    assert.ok(!idleTx.events.some((e) => e.event === 'AdvanceWrittenOff'));
    assert.equal(cli('job', '--job', P1).status, 'Refunded');
    assert.equal(await readVault('activeClaims', [keccak256(toBytes('ivy'))]), 0n);
    ok('idle-claim refund at exactly claim + 1 hour: offered by resume and job, built, and it sends back the full 3.00 with no write-off and frees the claim slot');

    await send(cliWith(r2, 'calldata', 'approve', '--post', ...idleArgs), customer);
    const post2 = cliWith(r2, 'calldata', 'postJob', ...idleArgs);
    await send(post2, customer);
    const P2 = post2.jobId;
    await send(cli('calldata', 'claimJob', '--job', P2, '--terms-file', postedTerms, '--from', ivy), ivy);
    const claimedAt2 = await readVault('claimedAt', [P2]);
    await send(cli('calldata', 'startWork', '--job', P2, '--from', ivy), ivy);
    await setChainTime(claimedAt2 + 3600n);
    const afterStart = cli('calldata', 'refund', '--job', P2, '--from', customer);
    assert.equal(afterStart.ok, false);
    assert.equal(afterStart.error, 'work_started');
    assert.equal(afterStart.data, undefined);
    assert.ok(afterStart.hint.startsWith('The operator started work (startWork), so the idle-claim refund no longer applies'));
    assert.ok(afterStart.hint.includes('If nothing is delivered by the deadline'));
    assert.ok(afterStart.hint.includes('refund then: you get back the full 3.00 USDT'));
    assert.ok(afterStart.hint.includes('dispute it within the 3-day review that starts at delivery'));
    assert.equal(afterStart.remedies.length, 3);
    await assert.rejects(write(vault, 'refund', [P2], customer)); // JobVault refuses it as well
    resumed = cli('resume', '--job', P2, '--address', customer);
    assert.equal(resumed.nextStep.idleClaim.ended, 'work started');
    assert.equal(resumed.nextStep.option, undefined);
    ok('after startWork the idle-claim refund is refused (and JobVault refuses it), with what is left: a deadline refund if nothing is delivered, a dispute within the 3-day review');

    await send(cliWith(r2, 'calldata', 'approve', '--post', ...idleArgs), customer);
    const post3 = cliWith(r2, 'calldata', 'postJob', ...idleArgs);
    await send(post3, customer);
    const P3 = post3.jobId;
    await send(cli('calldata', 'claimJob', '--job', P3, '--terms-file', postedTerms, '--from', jules), jules);
    const claimedAt3 = await readVault('claimedAt', [P3]);
    await send(cli('calldata', 'requestAdvance', '--job', P3, '--amount', '1', '--from', jules), jules);
    await send(cli('calldata', 'releaseAdvance', '--job', P3, '--ask-no', '1', '--full', '--from', customer), customer);
    await setChainTime(claimedAt3 + 3600n);
    const afterRelease = cli('calldata', 'refund', '--job', P3, '--from', customer);
    assert.equal(afterRelease.ok, false);
    assert.equal(afterRelease.error, 'released_early');
    assert.equal(afterRelease.data, undefined);
    assert.ok(afterRelease.hint.startsWith('Part of the price (1.00 USDT) was released early, so the idle-claim refund no longer applies'));
    assert.ok(afterRelease.hint.includes('you get back the 2.00 USDT still in escrow, and the 1.00 USDT released early is written off against the operator\'s Agent ID; nobody reimburses you'));
    await assert.rejects(write(vault, 'refund', [P3], customer));
    ok('after a release the idle-claim refund is refused (and JobVault refuses it), with the deadline refund and its write-off spelled out');

    // A15 when the deadline comes first: a posted job claimed less than 1 hour before its
    // deadline never reaches the idle-claim refund, so every view gives the deadline instead.
    await write(usdt, 'mint', [customer, u('3')], admin);
    await send(cliWith(r2, 'calldata', 'approve', '--post', ...idleArgs), customer);
    const post4 = cliWith(r2, 'calldata', 'postJob', ...idleArgs);
    await send(post4, customer);
    const P4 = post4.jobId;
    const deadline4 = (await readVault('getJob', [P4])).deadline;
    const claim4Args = ['calldata', 'claimJob', '--job', P4, '--terms-file', postedTerms, '--from', hank];
    // Mine the claim exactly one hour before the deadline, then restore the open post.
    const beforeTie = await pub.request({ method: 'evm_snapshot' });
    await pub.request({ method: 'evm_setNextBlockTimestamp', params: [Number(deadline4 - 3600n)] });
    await send(cli(...claim4Args, '--accept-short-deadline'), hank);
    assert.equal((await readVault('claimedAt', [P4])) + 3600n, deadline4);
    const tie = cli('job', '--job', P4).idleClaim;
    assert.equal(tie.possibleAt, isoOf(deadline4));
    assert.equal(tie.idleClaimOpensAt, tie.possibleAt);
    assert.match(tie.text, /no earlier refund than the deadline/, 'equal cutoffs give no earlier idle refund');
    assert.equal(cli('calldata', 'refund', '--job', P4, '--from', customer).error, 'before_deadline');
    await pub.request({ method: 'evm_revert', params: [beforeTie] });

    await setChainTime(deadline4 - 1800n);
    const guarded4 = cli(...claim4Args);
    assert.equal(guarded4.error, 'deadline_too_close', 'the 12-hour claim guard follows the latest block');
    assert.equal(guarded4.timeToDeliver?.timeLeft, '30m', 'the refusal shows the chain delivery window');
    const resume4 = cli('resume', '--job', P4, '--address', hank).nextStep;
    assert.equal(resume4.option?.action, 'claimJob', 'resume applies the chain-time claim guard');
    assert.equal(resume4.timeToDeliver.hoursLeft, 0.5, 'resume shows the chain delivery window');
    const claim4 = cli(...claim4Args, '--accept-short-deadline');
    assert.equal(claim4.summary.timeToDeliver.hoursLeft, 0.5, 'the accepted claim shows the chain delivery window');
    // The host thinks the deadline passed five seconds ago, but the latest block is still earlier.
    const clockFile = join(dir, 'fast-clock.cjs');
    writeFileSync(clockFile, `Date.now = () => ${(deadline4 + 5n) * 1000n};\n`);
    const fastHost = { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(clockFile)}`.trim() };
    const fastClaim = cliWith(fastHost, ...claim4Args, '--accept-short-deadline');
    assert.equal(fastClaim.simulation?.ok, true, 'a fast host clock cannot expire a valid claim');
    assert.ok(claim4.summary.startWork.startsWith(`The deadline (${isoOf(deadline4)}) is no more than 1 hour away`));
    assert.ok(claim4.summary.startWork.includes('no earlier refund than the deadline'), 'the claim summary gives the earlier of the two refund cutoffs');
    await send(claim4, hank);
    const claimedAt4 = await readVault('claimedAt', [P4]);
    const opens4 = isoOf(claimedAt4 + 3600n);
    assert.ok(claimedAt4 + 3600n > deadline4);
    await setChainTime(claimedAt4 + 300n);
    const early4 = cli('calldata', 'refund', '--job', P4, '--from', customer);
    assert.equal(early4.ok, false);
    assert.equal(early4.error, 'before_deadline');
    assert.equal(early4.data, undefined);
    assert.equal(early4.possibleAt, isoOf(deadline4));
    assert.equal(early4.secondsLeft, Number(deadline4 - claimedAt4 - 300n));
    assert.ok(early4.hint.includes(`Your earliest refund is at the deadline, ${isoOf(deadline4)}`));
    assert.ok(early4.hint.includes(`Build this again at or after ${isoOf(deadline4)}.`));
    assert.ok(!early4.hint.includes(`Build this again at or after ${opens4}`));
    const job4 = cli('job', '--job', P4);
    assert.equal(job4.idleClaim.deadlineFirst, true);
    assert.equal(job4.idleClaim.possible, false);
    assert.equal(job4.idleClaim.possibleAt, isoOf(deadline4));
    assert.equal(job4.idleClaim.idleClaimOpensAt, opens4);
    assert.ok(job4.nextSteps.some((s) => s.startsWith('Customer: The operator claimed this posted job at') && s.includes(`the customer may refund the full 3.00 USDT at ${isoOf(deadline4)}`)));
    assert.equal(cli('negotiation', '--job', P4).idleClaim.possibleAt, isoOf(deadline4));
    resumed = cli('resume', '--job', P4, '--address', customer);
    assert.equal(resumed.nextStep.idleClaim.possibleAt, isoOf(deadline4));
    assert.equal(resumed.nextStep.option, undefined);
    assert.ok(resumed.nextStep.text.includes(`the customer may refund the full 3.00 USDT at ${isoOf(deadline4)}`));
    assert.ok(!resumed.nextStep.text.includes(`nothing is released by ${opens4}`));
    resumed = cli('resume', '--job', P4, '--address', hank);
    assert.equal(resumed.nextStep.action, 'startWork');
    assert.ok(resumed.nextStep.text.includes('no earlier refund than the deadline'), 'the operator sees the earlier refund cutoff on resume');
    assert.ok(!resumed.nextStep.text.includes(`start before ${opens4}`));
    await setChainTime(deadline4);
    const late4 = cli('calldata', 'refund', '--job', P4, '--from', customer);
    assert.equal(late4.ok, true);
    assert.equal(late4.simulation.ok, true);
    assert.equal(late4.summary.customerGetsBack.usdt, '3.00');
    const custBefore4 = await balance(customer);
    await send(late4, customer);
    assert.equal((await balance(customer)) - custBefore4, u('3'));
    ok('a posted job claimed less than 1 hour before its deadline: claim, refund, job, negotiation and resume give the deadline as the customer\'s earliest refund (not claim + 1 hour), and the refund goes through at the deadline');

    // A16 past the deadline: the operator can still clear its open ask.
    const jobD = await directJob(hank, customer, '2'); // deadline: one day after its creation block
    await write(vault, 'requestAdvance', [jobD, u('0.5'), ZERO32], hank);
    await pub.request({ method: 'evm_increaseTime', params: [86400 + 60] });
    await pub.request({ method: 'evm_mine', params: [] });
    quote = cli('quote', '--job', jobD);
    assert.equal(quote.releaseBlocker.code, 3);
    assert.equal(quote.canWithdraw, true);
    assert.ok(quote.withdrawText.includes('withdrawing only clears it'));
    resumed = cli('resume', '--job', jobD, '--address', hank);
    assert.equal(resumed.nextStep.option.action, 'refund');
    assert.equal(resumed.nextStep.withdraw.action, 'withdrawAsk');
    assert.ok(resumed.nextStep.text.includes('the user may withdraw it (withdraw), which only clears it'));
    assert.ok(cli('job', '--job', jobD).nextSteps.some((s) => s.startsWith('The operator can withdraw ask #1')));
    const lateW = cli('calldata', 'withdrawAsk', '--job', jobD, '--ask-no', '1', '--from', hank);
    assert.equal(lateW.simulation.ok, true);
    assert.equal(lateW.summary.canAskAgain, false);
    assert.ok(lateW.summary.text.includes('The deadline has passed, so no new ask is possible on this job: withdrawing only clears this one.'));
    await send(lateW, hank);
    quote = cli('quote', '--job', jobD);
    assert.equal(quote.openAsk, null);
    assert.equal(quote.advanceStatus, 'Withdrawn');
    assert.equal(cli('calldata', 'declineAdvance', '--job', jobD, '--ask-no', '1', '--from', customer).error, 'no_open_ask');
    ok('after the deadline the operator can still withdraw its open ask (it only clears it): offered by quote, resume and job, then built and sent');

    // A17 applies to both parties. Each can still use its own exit while the job is disputed.
    await write(registry, 'setHandle', [admin, 'safe'], admin);
    await write(usdt, 'mint', [admin, u('2')], admin);
    for (const [op, cust] of [[hank, admin], [admin, customer]]) {
      const id = await directJob(op, cust, '2');
      await write(vault, 'startWork', [id], op);
      await write(vault, 'submitDelivery', [id, keccak256(toBytes('safe-party-work'))], op);
      const offer = cli('resume', '--job', id, '--address', cust).nextStep.option;
      assert.match(offer.text, /Safe cannot rule/, 'the dispute offer discloses when the current Safe is a party');
      await write(vault, 'dispute', [id], cust);
      await assert.rejects(pub.simulateContract({ ...vault, functionName: 'resolveDispute', args: [id, true], account: admin }), /NotAuthorized/);
      for (const command of ['job', 'negotiation']) {
        const exits = cli(command, '--job', id).afterDelivery;
        assert.deepEqual(exits.exits.map((e) => e.action), ['acceptDelivery', 'refund'], `${command} omits a ruling when the Safe is the ${op === admin ? 'operator' : 'customer'}`);
        assert.match(exits.line, /a later admin that is not a party/, 'the dispute summary identifies who could rule after an admin change');
      }
      await write(vault, op === admin ? 'refund' : 'acceptDelivery', [id], admin);
    }
    ok('the Safe cannot rule on its own job as customer or operator, and both parties retain their exits');

    console.log('\n  note publishing (POST /api/documents) is not covered: this test does not run the Floatline backend');
    console.log(`\nall ${step} checks passed`);
  } finally {
    anvil.kill();
    docServer?.child.kill();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
