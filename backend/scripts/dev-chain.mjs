// Local demo: starts a local chain, deploys JobVault, runs jobs into every state and every way an
// ask for an early release can end, and serves the API and the merchant on top of it. For
// building and checking the website.
//
//   node scripts/dev-chain.mjs          # API on http://localhost:8787, chain on :8545
//
// Nothing here touches a real network or real money: the USDT and the Agent ID registry are
// mocks. Needs `forge build` in ../contracts and anvil on PATH (or ANVIL=/path/to/anvil). Every
// approval is for the exact amount the next call pulls. Stop with Ctrl+C.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createPublicClient, createWalletClient, http, parseUnits, getAddress, keccak256, toHex, toBytes, zeroHash } from 'viem';
import { loadConfig } from '../src/config.mjs';
import { createApp } from '../src/server.mjs';
import { noteFile } from '../src/documents.mjs';
import { readChain, termsFile, reportFile } from './demo-reports.mjs';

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
  if (!existsSync(path)) throw new Error(`missing ${path}; run "forge build --skip test" in contracts/ first`);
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

// The jobs the demo runs, oldest first: history (some of it needs the clock moved past a review
// period), then the live jobs. op and cust name accounts from main(). A posted job is posted by
// its customer with the price escrowed, and op is whoever claims it (none: nobody has yet).
//
// talk is the negotiation, run right after the job is funded or claimed: the operator asks (and
// may withdraw its open ask), and the customer declines (plain, or with a lower figure) or
// releases all or part of the ask. An ask, decline or release may carry a note; publish: false
// leaves a note's hash on chain with the file unpublished. A withdrawal carries no note.
// Every operator starts at a 50% rate and a 1.80 USDT limit; the comments give the cap at the ask.
const PLAN = [
  // tidewright: released in full, then accepted. Credited (first settlement with harborlane): 50% to 55%.
  {
    op: 'opA', cust: 'custA', price: '3', expense: '0.25', end: 'accepted', // cap 1.50
    talk: [
      { ask: '1.50', note: 'Asking for half now to pay for the dataset; the rest at acceptance.' },
      { release: '1.50', note: 'Fine. Released in full.' },
    ],
  },
  // ledgerfox: a cash counter (part of the ask released), then settled without the customer's
  // acceptance after the review period: no credit.
  {
    op: 'opB', cust: 'custB', price: '3.5', expense: '0.2', end: 'finalized', // cap 1.75
    talk: [
      { ask: '1.60', note: 'Two data pulls up front; 1.60 covers both.' },
      { release: '1.00', note: 'Releasing 1.00 now, the rest when we accept.' },
    ],
  },
  // northpier claims maplequay's posted job, has 1.00 released, delivered and accepted: credited.
  {
    posted: true, op: 'opD', cust: 'custB', price: '3', expense: '0.2', end: 'accepted', // cap 1.50
    talk: [{ ask: '1.00' }, { release: '1.00' }],
  },
  // quillbyte: released, then walked away (refunded by the operator before delivery). The release
  // is written off: harborlane gets back only what was in escrow, quillbyte's rate drops 15 points
  // and its limit loses the 1.20 for good.
  {
    op: 'opC', cust: 'custA', price: '3', end: 'walked-away', // cap 1.50
    talk: [
      { ask: '1.20', note: 'Need 1.20 now for compute.' },
      { release: '1.20', note: 'Released. Please deliver by the deadline.', publish: false },
    ],
  },
  // tidewright again, new customer: declined with a suggestion, asked again at that figure,
  // released, accepted. Credited (first settlement with maplequay): 55% to 60%.
  {
    op: 'opA', cust: 'custB', price: '4', expense: '0.15', end: 'accepted', // cap 2.20 (55%)
    talk: [
      { ask: '2.00', note: 'Half of the price now; the scraping job has to be paid in advance.' },
      { decline: true, suggest: '1.20', note: 'Not 2.00 before we see anything. We would release 1.20.' },
      { ask: '1.20', note: 'Agreed, 1.20.' },
      { release: '1.20' },
    ],
  },
  { op: 'opD', cust: 'custC', price: '3', end: 'accepted' }, // no ask: paid in full at acceptance
  // quillbyte, after its write-off: a small ask, declined with no counter, then delivered and
  // accepted with nothing released early.
  {
    op: 'opC', cust: 'custB', price: '3', budget: '1', end: 'accepted', // cap 0.60 (headroom)
    talk: [
      { ask: '0.50', note: 'A small amount for API credits.' },
      { decline: true, note: 'Not this time: we pay on acceptance.' },
    ],
  },
  { op: 'opC', cust: 'custB', price: '3', end: 'disputed-refund' },
  // tidewright with harborlane again: released and accepted, but the pair already gave its one
  // credit, so the rate does not move.
  {
    op: 'opA', cust: 'custA', price: '5', expense: '0.25', end: 'accepted', // cap 2.80 (headroom)
    talk: [{ ask: '2.00' }, { release: '2.00' }],
  },
  { op: 'opD', cust: 'custA', price: '3', end: 'cancelled' },
  { posted: true, cust: 'custA', price: '2', end: 'withdrawn' }, // nobody claimed it; harborlane took it back
  // ── live right now ──
  // An ask nobody answered before the job's short deadline passed: it has lapsed, and the job can
  // now only be refunded.
  {
    op: 'opD', cust: 'custC', price: '2.5', deadlineHours: 2, end: 'funded', // cap 1.375 (55%)
    talk: [{ ask: '1.00', note: 'Asking 1.00 to start the survey.' }],
  },
  { op: 'opA', cust: 'custB', price: '4', expense: '0.1', end: 'delivered' },
  { op: 'opB', cust: 'custA', price: '3', end: 'disputed' },
  // An ask left open at delivery: it lapsed when the work was delivered.
  {
    op: 'opD', cust: 'custA', price: '3', expense: '0.2', end: 'delivered', // cap 1.65
    talk: [{ ask: '0.80', note: 'Would like 0.80 now for the data purchase.' }],
  },
  // Released, work in progress: the release is outstanding until the job ends.
  {
    op: 'opA', cust: 'custC', price: '4', budget: '2', expense: '0.2', end: 'started', // cap 2.00 (budget)
    talk: [{ ask: '1.50' }, { release: '1.50', note: 'Released in full.' }],
  },
  // An open ask that replaced an earlier one: the customer can answer ask #2 only.
  {
    op: 'opB', cust: 'custB', price: '3', end: 'funded', // cap 1.50
    talk: [{ ask: '1.50' }, { ask: '1.20', note: 'Lowered to 1.20: only the data purchase needs paying up front.' }],
  },
  { op: 'opC', cust: 'custC', price: '2.5', end: 'created' },
  { posted: true, op: 'opC', cust: 'custB', price: '3', budget: '1', end: 'funded' }, // claimed by quillbyte
  { posted: true, cust: 'custA', price: '4', budget: '1.5', end: 'created' }, // open to claim
  { posted: true, cust: 'custC', price: '2.5', end: 'created' }, // open to claim
  // ── the latest moves ──
  // ledgerfox asks, then withdraws its own ask, asks again for less, has that released, and is
  // accepted. Not credited: the release is under 1 USDT.
  {
    op: 'opB', cust: 'custC', price: '3', expense: '0.2', end: 'accepted', // cap 1.50
    talk: [
      { ask: '1.40', note: 'Asking 1.40 for two data pulls before I start.' },
      { withdraw: true }, // the second pull turned out to be free
      { ask: '0.90', note: 'One paid pull is enough after all: 0.90.' },
      { release: '0.90', note: 'Released in full.' },
    ],
  },
  // ledgerfox claims harborlane's posted job and never starts work. More than an hour after the
  // claim, harborlane takes the full price back: an idle-claim refund, nothing written off, and
  // one dropped claim on ledgerfox's record.
  { posted: true, op: 'opB', cust: 'custA', price: '2.5', end: 'idle-refund' },
  // northpier claims maplequay's posted job last of all and has not started: the hour after
  // which maplequay could take the price back is still running (see TAIL below).
  { posted: true, op: 'opD', cust: 'custB', price: '3', budget: '1.5', end: 'funded' },
];
// How long the clock runs on after the last step, so the claim just above is part way into its
// hour: the API's idleClaimRefund on that job shows about 40 minutes to go.
const TAIL = 20 * 60;

// The question each job's customer asks (demo-reports.mjs), in plan order. A delivered job's
// report is worked out from the chain at the moment it is delivered, so later answers see more.
const QUESTION = ['rules', 'settled', 'releases', 'writeoffs', 'negotiation', 'rates', 'writeoffs', 'timing', 'settled', 'escrow', 'posted',
  'negotiation', 'escrow', 'timing', 'releases', 'rates', 'rules', 'settled', 'posted', 'releases', 'escrow',
  'negotiation', 'posted', 'timing'];
PLAN.forEach((spec, i) => (spec.q = QUESTION[i]));

// The steps a job takes to reach its end state, in order. The negotiation (talk) runs after
// funding; a posted job is created and funded in one step (post) and taken on in the next (claim).
const WORK = ['create', 'fund', 'start', 'expense', 'deliver'];
const STEPS = {
  created: ['create'],
  cancelled: ['create', 'cancel'],
  withdrawn: ['create', 'withdraw'],
  funded: ['create', 'fund'],
  started: WORK.slice(0, 4),
  'walked-away': ['create', 'fund', 'start', 'refund'],
  delivered: WORK,
  accepted: [...WORK, 'accept'],
  finalized: [...WORK, 'finalize'],
  disputed: [...WORK, 'dispute'],
  'disputed-refund': [...WORK, 'dispute', 'rule'],
  'idle-refund': ['create', 'fund', 'idle-refund'], // posted: post, claim, then the customer's refund
};
const stepsOf = (spec) =>
  STEPS[spec.end]
    .flatMap((s) => (spec.posted && s === 'create' ? ['post'] : spec.posted && s === 'fund' ? ['claim'] : [s]))
    .filter((s) => s !== 'expense' || spec.expense)
    .flatMap((s) => (s === 'fund' || s === 'claim' ? [s, ...(spec.talk ?? []).map((m) => ({ move: m }))] : [s]));
const kindOf = (m) => (m.ask ? 'ask' : m.decline ? 'decline' : m.withdraw ? 'withdraw' : 'release');

// How long before each step, in seconds, so a job page's timeline reads like real work: funded a
// few minutes after it was posted, an ask soon after, an answer some minutes later, delivered an
// hour or so after work started. Fixed per job (i), so a rerun gives the same chain.
function pause(step, i) {
  const spread = (base, range, k) => base + ((i * k) % range);
  if (typeof step === 'object') return kindOf(step.move) === 'ask' ? spread(45, 90, 53) : spread(300, 900, 61);
  switch (step) {
    case 'create':
    case 'post': return spread(1500, 1500, 977); // jobs arrive some minutes apart
    case 'fund': return spread(240, 300, 131);
    case 'claim': return spread(600, 1800, 131);
    case 'start': return spread(120, 240, 71);
    case 'expense': return spread(600, 1200, 97);
    case 'deliver': return spread(2400, 3600, 389);
    case 'finalize': return 3 * 86400 + 60; // the review period has to run out first
    case 'idle-refund': return 3600 + spread(300, 1200, 97); // JobVault.CLAIM_START_GRACE has to pass first
    case 'rule': return spread(7200, 3600, 263);
    default: return spread(900, 2700, 211); // accept, refund, dispute, cancel
  }
}

async function main() {
  // Start the chain in the past by every pause the plan takes, so after the demo moves the clock
  // forward the chain's clock ends at the wall clock: every job is dated before now, the last
  // step TAIL ago, and a time the API gives (such as idleClaimRefund.possibleFrom) agrees with
  // the countdown next to it when the demo starts serving.
  const planned = PLAN.reduce((t, spec, i) => t + stepsOf(spec).reduce((a, s) => a + pause(s, i), 0), 0) + TAIL;
  const genesis = Math.floor(Date.now() / 1000) - planned;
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
  const deploymentBlock = Number(await pub.getBlockNumber({ cacheTime: 0 }));

  const handles = { [opA]: 'tidewright', [opB]: 'ledgerfox', [opC]: 'quillbyte', [opD]: 'northpier', [custA]: 'harborlane', [custB]: 'maplequay', [custC]: 'saltmarsh' };
  for (const [addr, handle] of Object.entries(handles)) await write(registry, 'setHandle', [addr, handle], admin);

  // The whole setup: a job cap, then unpause. No seed, no wiring, no allow-list.
  await write(vault, 'setMaxJobPayment', [u('5')], admin);
  await write(vault, 'setPaused', [false], admin);
  for (const c of [custA, custB, custC]) await write(usdt, 'mint', [c, u('60')], admin);
  for (const o of [opA, opB, opC, opD]) await write(usdt, 'mint', [o, u('2')], admin); // for data purchases

  let n = 0;
  // Every brief, report and published note the demo writes; published to the API once it is up.
  const files = [];
  const anchor = (bytes) => {
    files.push(bytes);
    return keccak256(bytes);
  };
  const text = (s) => Buffer.from(s, 'utf8');
  const now = async () => Number((await pub.getBlock()).timestamp);
  const iso = async () => new Date((await now()) * 1000).toISOString();

  const who = { opA, opB, opC, opD, custA, custB, custC };
  const tally = { asks: 0, declines: 0, suggestions: 0, releases: 0, withdrawals: 0, notes: 0, unpublished: 0 };

  /// Run one job of the plan through its steps, the clock moved forward before each one.
  async function job(spec, i) {
    const op = who[spec.op];
    const cust = who[spec.cust];
    const salt = toHex(++n, { size: 32 });
    const price = spec.price;
    const budget = spec.budget ?? spec.price;
    const deadlineIn = (spec.deadlineHours ?? 48) * 3600;
    let id, termsHash, expense;
    let askNo = 0;
    let asked = null;
    for (const step of stepsOf(spec)) {
      await skip(pause(step, i));
      if (typeof step === 'object') {
        // One negotiation move, with its note file hashed into the event.
        const m = step.move;
        const move = kindOf(m);
        if (move === 'withdraw') {
          // The operator takes back its own open ask. AdvanceWithdrawn carries no note.
          await write(vault, 'withdrawAsk', [id, askNo], op);
          tally.withdrawals++;
          continue;
        }
        if (move === 'ask') {
          askNo += 1;
          asked = m.ask;
        }
        const amountUSDT = move === 'ask' ? m.ask : move === 'release' ? m.release : asked;
        let noteHash = zeroHash;
        if (m.note) {
          const bytes = noteFile({ jobId: id, move, askNo, amountUSDT, suggestedUSDT: m.suggest, text: m.note });
          noteHash = keccak256(bytes);
          if (m.publish === false) tally.unpublished++;
          else {
            files.push(bytes);
            tally.notes++;
          }
        }
        if (move === 'ask') {
          await write(vault, 'requestAdvance', [id, u(m.ask), noteHash], op);
          tally.asks++;
        } else if (move === 'decline') {
          await write(vault, 'declineAdvance', [id, askNo, m.suggest ? u(m.suggest) : 0n, noteHash], cust);
          tally.declines++;
          if (m.suggest) tally.suggestions++;
        } else {
          await write(vault, 'releaseAdvance', [id, askNo, u(m.release), noteHash], cust);
          tally.releases++;
        }
        continue;
      }
      switch (step) {
        case 'create': {
          id = await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'deriveJobId', args: [op, salt] });
          const deadline = BigInt((await now()) + deadlineIn);
          termsHash = anchor(text(termsFile({ q: spec.q, operator: op, customer: cust, price, budget, createdAt: await iso() })));
          await write(vault, 'createJob', [salt, cust, op, u(price), u(budget), termsHash, deadline], op);
          break;
        }
        case 'post': {
          id = await pub.readContract({ address: vault.address, abi: vault.abi, functionName: 'derivePostedJobId', args: [cust, salt] });
          const deadline = BigInt((await now()) + deadlineIn);
          termsHash = anchor(text(termsFile({ q: spec.q, customer: cust, price, budget, createdAt: await iso() })));
          await write(usdt, 'approve', [vault.address, u(price)], cust); // exactly the price postJob pulls
          await write(vault, 'postJob', [salt, u(price), u(budget), termsHash, deadline], cust);
          break;
        }
        case 'claim': await write(vault, 'claimJob', [id, termsHash], op); break;
        case 'withdraw': await write(vault, 'cancelPosted', [id], cust); break;
        case 'cancel': await write(vault, 'cancel', [id], op); break;
        case 'fund':
          await write(usdt, 'approve', [vault.address, u(price)], cust); // exactly the price fund pulls
          await write(vault, 'fund', [id], cust);
          break;
        case 'start': await write(vault, 'startWork', [id], op); break;
        case 'expense': {
          const pay = await write(usdt, 'transfer', [merchant, u(spec.expense)], op);
          await write(vault, 'recordExpense', [id, u(spec.expense), keccak256(toHex(`${pay.transactionHash}-receipt`))], op);
          expense = { amount: u(spec.expense), tx: pay.transactionHash };
          break;
        }
        case 'deliver': {
          // The analyst's answer, worked out from everything on chain up to this moment.
          const chain = await readChain({ pub, vault, usdt, fromBlock: deploymentBlock, names: handles });
          const deliveryHash = anchor(text(await reportFile(chain, { q: spec.q, operator: op, customer: cust, expense })));
          await write(vault, 'submitDelivery', [id, deliveryHash], op);
          break;
        }
        case 'accept': await write(vault, 'acceptDelivery', [id], cust); break;
        case 'finalize': await write(vault, 'finalizeDelivery', [id], op); break;
        case 'refund': await write(vault, 'refund', [id], op); break;
        case 'idle-refund': await write(vault, 'refund', [id], cust); break; // the customer, on a claim left idle
        case 'dispute': await write(vault, 'dispute', [id], cust); break;
        case 'rule': await write(vault, 'resolveDispute', [id, spec.end === 'disputed-refund'], admin); break;
      }
    }
    return id;
  }

  let lastPosted;
  for (const [i, spec] of PLAN.entries()) {
    const id = await job(spec, i);
    if (spec.posted && spec.end === 'created') lastPosted = id;
  }
  await skip(TAIL);
  // A wallet with no Agent ID tries and fails to create a job and to claim one; it must not
  // appear anywhere.
  const junk = keccak256(toBytes('no-agent-id-terms'));
  await write(vault, 'createJob', [toHex(999, { size: 32 }), custA, stranger, u('3'), u('3'), junk, BigInt((await now()) + 86400)], stranger).catch(() => {});
  await write(vault, 'claimJob', [lastPosted, junk], stranger).catch(() => {});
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
  const { app, indexer, documents } = createApp(cfg);
  await indexer.sync();
  for (const bytes of files) await documents.publish(new Uint8Array(bytes));
  setInterval(() => indexer.sync().catch(() => {}), 3000);
  serve({ fetch: app.fetch, port: API_PORT });

  const ends = PLAN.reduce((m, s) => ((m[s.end] = (m[s.end] ?? 0) + 1), m), {});
  const settled = (ends.accepted ?? 0) + (ends.finalized ?? 0);
  const refunded = (ends['walked-away'] ?? 0) + (ends['disputed-refund'] ?? 0) + (ends['idle-refund'] ?? 0);
  const ended = settled + refunded + (ends.cancelled ?? 0) + (ends.withdrawn ?? 0);
  console.log(`\nFloatline local demo is running. Nothing here is on a real network.\n`);
  console.log(`  API        http://localhost:${API_PORT}   (try /api/stats, /api/jobs, /api/rules, /api/gate, /api/reports, /catalog)`);
  console.log(`  chain      ${RPC} (chain 31337)`);
  console.log(`  JobVault   ${vault.address}`);
  console.log(`  operators  ${opA} (tidewright.ai), ${opB} (ledgerfox.ai), ${opC} (quillbyte.ai), ${opD} (northpier.ai)`);
  console.log(`  customers  ${custA} (harborlane.ai), ${custB} (maplequay.ai), ${custC} (saltmarsh.ai)`);
  console.log(`  no Agent ID ${stranger}`);
  console.log(
    `\n  ${PLAN.length} jobs: ${settled} settled, ${refunded} refunded (one an idle claim the customer took back), ${(ends.cancelled ?? 0) + (ends.withdrawn ?? 0)} cancelled (one a withdrawn posted job), and ${PLAN.length - ended} live.` +
      `\n  ${tally.asks} asks for an early release: ${tally.releases} released (in full, in part, after a suggestion), ${tally.declines} declined` +
      `\n  (${tally.suggestions} with a suggestion), ${tally.withdrawals} withdrawn by the operator and asked again, one walked away from and written off,` +
      `\n  one lapsed at delivery, one lapsed at its deadline, and one replaced and still open. One posted job was claimed` +
      `\n  ${Math.round(TAIL / 60)} minutes ago (chain time) and not started. ${tally.notes} notes published, ${tally.unpublished} left unpublished.` +
      `\n  Every job has a published brief, and every delivered job a report worked out from this chain.\n  Ctrl+C to stop.`,
  );
}

main().catch((e) => {
  console.error(e.shortMessage ?? e);
  process.exit(1);
});
