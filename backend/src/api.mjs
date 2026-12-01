// Read-only API for the website. Everything comes from the event index plus a few live
// JobVault reads, cached briefly. Nothing here takes a name: lookups are by address or job ID,
// and a .ai handle is only ever shown next to an address that is already on chain in Floatline.

import { parseEventLogs, parseUnits, getAddress, isAddress, isHex, toHex } from 'viem';
import { VAULT_ABI, ERC20_ABI, REGISTRY_ABI } from './abi.mjs';
import { lower, money, iso, ttlCache, mapLimit } from './chain.mjs';
import { HttpError } from './merchant.mjs';
import { rowAdvanceStatus, ZERO_ADDRESS, CLAIM_START_GRACE_S } from './indexer.mjs';

const STATUSES = ['Created', 'Funded', 'InProgress', 'Delivered', 'Accepted', 'Refunded', 'Cancelled', 'Posted'];
const ADVANCE_STATUSES = ['None', 'Asked', 'Declined', 'Withdrawn', 'Released', 'Settled', 'WrittenOff', 'Lapsed', 'NoRelease'];
const REFUND_REASONS = ['operator', 'idleClaim', 'timeout', 'ruling'];
const LIVE = new Set(['Posted', 'Funded', 'InProgress', 'Delivered']); // escrow still held
const ASKING = new Set(['Funded', 'InProgress']); // the asking window; also, not yet delivered
const HOLDER_TTL_S = 600;
const STARTING_RATE_BPS = 5000; // JobVault.BASE_BPS
const MAX_ASKS = 3; // JobVault.MAX_ASKS
const REVIEW_PERIOD_S = 3 * 86400; // JobVault.REVIEW_PERIOD
// The JobVault events each followed, in the same call, by one USDT transfer out of JobVault.
const PAYOUT_EVENTS = new Set(['AdvanceReleased', 'JobSettled', 'JobRefunded', 'JobCancelled']);

// What the blocker codes of JobVault.releasable mean (spec 19, A5).
const ASK_BLOCKED = {
  1: 'No job with this ID is on chain.',
  2: 'The job is not Funded or InProgress, so no ask can be made.',
  3: 'The deadline has passed, so no ask can be made.',
  4: 'An amount was already released on this job; there is one release per job.',
  5: 'All 3 asks on this job are used.',
  6: 'JobVault is paused, so no ask can be made.',
  7: "The cap from the operator's Agent ID record is below 0.10 USDT, the smallest ask.",
};
const RELEASE_BLOCKED = {
  1: 'No job with this ID is on chain.',
  2: 'The job is not Funded or InProgress, so nothing can be released.',
  3: 'The deadline has passed, so nothing can be released.',
  4: 'An amount was already released on this job; there is one release per job.',
  6: 'JobVault is paused, so nothing can be released.',
  8: 'No ask is open.',
  9: "The cap from the operator's Agent ID record fell below this ask's smallest release.",
};

/// The term of min(byRate, headroom, budget) that set the cap; a tie is named in the order
/// budget, headroom, rate.
function limitedBy({ cap, byRate, headroom, budget }) {
  if (cap === budget) return 'budget';
  if (cap === headroom) return 'headroom';
  if (cap === byRate) return 'rate';
  return null;
}

/// `machineClock` is this machine's clock in milliseconds, used only when the node cannot give the
/// latest block; a test can replace it.
export function createApi({ cfg, db, client, indexer, documents, machineClock = Date.now }) {
  const cache = ttlCache(cfg.cacheMs);
  const receipts = new Map();
  const vault = lower(cfg.jobVault);
  const explorerTx = (h) => (cfg.explorer && h ? `${cfg.explorer}/tx/${h}` : null);
  const explorerAddr = (a) => (cfg.explorer && a ? `${cfg.explorer}/address/${a}` : null);
  const readVault = (functionName, args = []) => client.readContract({ address: cfg.jobVault, abi: VAULT_ABI, functionName, args });
  const idHash = (id) => (id ? toHex(BigInt(id), { size: 32 }) : null);

  /// The chain's clock: the latest block's timestamp. Deadlines are compared with this, as the
  /// contract does. If the node cannot answer, this machine's clock is used and `fromChain` is
  /// false; no time-based action is then shown as possible now.
  async function clock() {
    try {
      return { now: await cache('chain-now', async () => Number((await client.getBlock({ blockTag: 'latest' })).timestamp)), fromChain: true };
    } catch {
      return { now: Math.floor(machineClock() / 1000), fromChain: false };
    }
  }
  const NO_CHAIN_TIME = "The chain's time could not be read just now";

  // ── handles, address -> name, cached; for display only ──

  /// `unknown` means the registry could not be read and nothing was read before. Nothing is
  /// stored for it, so the next call asks again. Nothing is counted from this: the holder gate
  /// rests on what JobVault itself checked at the time of each call.
  async function holder(address) {
    const key = lower(address);
    const now = Math.floor(Date.now() / 1000);
    const row = db.get('SELECT * FROM holders WHERE address = ?', key);
    const cached = () => ({ isHolder: row.is_holder === 1, handle: row.handle || null, checkedAt: row.fetched_at });
    if (row && now - row.fetched_at < HOLDER_TTL_S) return cached();
    try {
      const [balance, handle] = await Promise.all([
        client.readContract({ address: cfg.registry, abi: REGISTRY_ABI, functionName: 'balanceOf', args: [address] }),
        client.readContract({ address: cfg.registry, abi: REGISTRY_ABI, functionName: 'handleOf', args: [address] }),
      ]);
      const isHolder = balance > 0n && handle.length > 0;
      db.run(
        'INSERT INTO holders (address, handle, is_holder, fetched_at) VALUES (?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET handle = excluded.handle, is_holder = excluded.is_holder, fetched_at = excluded.fetched_at',
        key, isHolder ? handle : '', isHolder ? 1 : 0, now,
      );
      return { isHolder, handle: isHolder ? handle : null, checkedAt: now };
    } catch {
      // Registry unreachable: fall back to the last known answer rather than failing the page.
      return row ? cached() : { isHolder: false, handle: null, checkedAt: null, unknown: true };
    }
  }

  async function party(address) {
    const h = await holder(address);
    return { address: getAddress(address), agentId: h.handle ? `${h.handle}.ai` : null, url: explorerAddr(getAddress(address)) };
  }

  // ── jobs ──

  function jobBase(r, now) {
    const released = BigInt(r.advance_released);
    return {
      jobId: r.job_id,
      status: r.status,
      price: money(r.price),
      budget: money(r.budget),
      expensesRecorded: money(r.expenses),
      termsHash: r.terms_hash,
      deliveryHash: r.delivery_hash,
      deadline: iso(r.deadline),
      createdAt: iso(r.created_ts),
      createdTx: r.created_tx,
      createdTxUrl: explorerTx(r.created_tx),
      // Posted: the customer posted it already funded, for any other Agent ID holder to claim.
      posted: r.posted === 1,
      claimedAt: iso(r.claimed_ts),
      claimedTx: r.claimed_tx ?? null,
      claimedTxUrl: explorerTx(r.claimed_tx),
      deliveredAt: iso(r.delivered_ts),
      disputed: r.disputed === 1,
      endedAt: iso(r.ended_ts),
      endedTx: r.ended_tx,
      endedTxUrl: explorerTx(r.ended_tx),
      // The early release: part of the customer's own escrowed price, released by the customer.
      advance: {
        status: rowAdvanceStatus(r, now),
        asks: r.advance_asks,
        openAsk: money(r.advance_open_ask),
        released: money(released),
        // The cap and rate carried by the latest ask or by the release.
        cap: r.advance_cap ? money(r.advance_cap) : null,
        rateBps: r.advance_rate_bps ?? null,
        releasedAt: iso(r.advance_released_ts),
        releasedTx: r.advance_released_tx ?? null,
        releasedTxUrl: explorerTx(r.advance_released_tx),
      },
      settlement:
        r.status === 'Accepted'
          ? {
              releasedEarly: money(released),
              operatorNet: money(r.operator_net ?? r.price),
              acceptedByCustomer: r.explicit_acceptance === 1,
              credited: r.credited === 1,
            }
          : null,
      // reason: operator, idleClaim (the customer, on a claim left idle an hour), timeout (the
      // customer or the Safe after the deadline) or ruling (the Safe's dispute ruling).
      refund:
        r.status === 'Refunded'
          ? { customerAmount: money(BigInt(r.price) - released), writtenOff: money(released), penalty: r.advance_penalty === 1, reason: r.refund_reason ?? null }
          : null,
    };
  }

  /// JobVault's pause flag and current per-job price cap, read live and cached briefly.
  const pauseAndCap = () => cache('pause-and-cap', () => Promise.all([readVault('paused'), readVault('maxJobPayment')]));

  /// Whether claimJob on this posted job would pass the checks that do not depend on who calls:
  /// not paused, before the deadline, and a price within the current maxJobPayment (the Safe can
  /// lower the cap after a job is posted; claimJob then reverts JobTooLarge). If JobVault or the
  /// chain's time cannot be read, the job is not shown as claimable.
  async function claimCheck(r, now, fromChain) {
    let live = null;
    try {
      live = await pauseAndCap();
    } catch {
      // handled below
    }
    if (live && live[0]) return { claimable: false, because: 'JobVault is paused, so no job can be claimed.' };
    if (!fromChain) return { claimable: false, because: `${NO_CHAIN_TIME}, so whether the deadline has passed is unknown.` };
    if (now >= r.deadline) return { claimable: false, because: 'The deadline has passed.' };
    if (!live) return { claimable: false, because: 'JobVault could not be read just now, so whether it can be claimed is unknown.' };
    if (BigInt(r.price) > live[1]) {
      return { claimable: false, because: `The price is above the current job cap of ${money(live[1]).usdt} USDT, so claimJob would revert.` };
    }
    return { claimable: true, because: null };
  }

  async function jobView(r, { now, fromChain }) {
    const unclaimed = r.operator === ZERO_ADDRESS;
    const [customer, operator] = await Promise.all([party(r.customer), unclaimed ? null : party(r.operator)]);
    // The brief's title, when the terms file is published: lists read better with it.
    const view = { ...jobBase(r, now), customer, operator, title: documents ? documents.titleOf(r.terms_hash) : null };
    if (r.status !== 'Posted') return view;
    // An open job's brief travels with it, so the board can show what is asked without a second read.
    const brief = documents ? documents.forJob(r).brief : null;
    const claim = await claimCheck(r, now, fromChain);
    return { ...view, claimable: claim.claimable, claimBlockedBecause: claim.because, brief };
  }

  async function listJobs({ status, party: who, advance, limit = 50, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (status) {
      const s = STATUSES.find((x) => x.toLowerCase() === String(status).toLowerCase());
      if (s) {
        where.push('status = ?');
        params.push(s);
      } else if (String(status).toLowerCase() === 'open') {
        where.push("status IN ('Posted','Created','Funded','InProgress','Delivered')");
      } else throw new HttpError(400, 'bad_status', `status must be one of: open, ${STATUSES.join(', ')}`);
    }
    if (who) {
      if (!isAddress(who)) throw new HttpError(400, 'bad_address', 'party must be a 0x address.');
      where.push('(operator = ? OR customer = ?)');
      params.push(lower(who), lower(who));
    }
    let wanted = null;
    if (advance) {
      wanted = ADVANCE_STATUSES.find((x) => x.toLowerCase() === String(advance).toLowerCase());
      if (!wanted) throw new HttpError(400, 'bad_advance_status', `advance must be one of: ${ADVANCE_STATUSES.join(', ')}`);
    }
    const clk = await clock();
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    let rows = db.all(`SELECT * FROM jobs ${clause} ORDER BY created_block DESC, job_id`, ...params);
    // The display status depends on the clock (Lapsed), so it is filtered here, not in SQL.
    if (wanted) rows = rows.filter((r) => rowAdvanceStatus(r, clk.now) === wanted);
    const page = rows.slice(off, off + lim);
    return { total: rows.length, limit: lim, offset: off, jobs: await mapLimit(page, 8, (r) => jobView(r, clk)), ...indexer.state() };
  }

  /// One transaction's USDT transfers and JobVault payout events, in log order. Cached by hash.
  async function txLogs(txHash) {
    if (!receipts.has(txHash)) {
      const r = await client.getTransactionReceipt({ hash: txHash });
      const transfers = parseEventLogs({
        abi: ERC20_ABI,
        logs: r.logs.filter((l) => lower(l.address) === lower(cfg.usdt)),
        eventName: 'Transfer',
        strict: false,
      }).map((e) => ({ logIndex: Number(e.logIndex), from: lower(e.args.from), to: lower(e.args.to), value: e.args.value.toString() }));
      const payouts = parseEventLogs({ abi: VAULT_ABI, logs: r.logs.filter((l) => lower(l.address) === vault), strict: false })
        .filter((e) => PAYOUT_EVENTS.has(e.eventName))
        .map((e) => ({ logIndex: Number(e.logIndex), name: e.eventName, jobId: lower(e.args.jobId) }))
        .sort((x, y) => x.logIndex - y.logIndex);
      receipts.set(txHash, { transfers, payouts });
      if (receipts.size > 2000) receipts.delete(receipts.keys().next().value);
    }
    return receipts.get(txHash);
  }

  /// The USDT that JobVault paid for this job in one step, with the job's parties named. One
  /// transaction can pay out for several jobs (a Safe or smart-wallet batch), so a transfer
  /// belongs to the job only when it comes after the job's own `eventName` (AdvanceReleased,
  /// JobSettled or JobRefunded) and before the next payout event in the transaction, leaves
  /// JobVault, and goes to `payee` for exactly `amount`. JobVault makes that transfer last in
  /// the same call, so each job gets its own payout and no other.
  async function payoutIn(txHash, jobId, eventName, payee, amount, names) {
    const { transfers, payouts } = await txLogs(txHash);
    const own = payouts.find((p) => p.name === eventName && p.jobId === jobId);
    if (!own) return [];
    const next = payouts.find((p) => p.logIndex > own.logIndex);
    const t = transfers.find(
      (x) =>
        x.logIndex > own.logIndex &&
        (!next || x.logIndex < next.logIndex) &&
        x.from === vault &&
        x.to === lower(payee) &&
        x.value === BigInt(amount).toString(),
    );
    if (!t) return [];
    const label = (a) => names[a] ?? null;
    return [{ order: 1, logIndex: t.logIndex, from: getAddress(t.from), fromLabel: label(t.from), to: getAddress(t.to), toLabel: label(t.to), amount: money(t.value) }];
  }

  function settlementCreditChange(row, events) {
    if (row.credited !== 1 || !row.operator_id) return null;
    const recorded = events.find((e) => e.name === 'CreditRepaymentRecorded' && e.tx_hash === row.ended_tx);
    if (!recorded) return null;
    // JobVault emits RateChanged immediately after this job's credited settlement. Use that
    // exact log, even when a transaction settles multiple jobs or the operator changed wallets.
    const after = db.get(
      `SELECT json_extract(args, '$.newRateBps') AS rate FROM events
       WHERE block = ? AND log_index = ? AND tx_hash = ? AND name = 'RateChanged'
         AND json_extract(args, '$.agentId') = ?`,
      recorded.block, recorded.log_index + 1, recorded.tx_hash, row.operator_id,
    );
    if (!after) return null;
    // Other jobs can settle or be written off after the release, so the release's rate is not
    // the prior rate.
    const before = db.get(
      `SELECT json_extract(args, '$.newRateBps') AS rate FROM events
       WHERE name = 'RateChanged' AND json_extract(args, '$.agentId') = ?
         AND (block, log_index) < (?, ?)
       ORDER BY block DESC, log_index DESC LIMIT 1`,
      row.operator_id, recorded.block, recorded.log_index,
    );
    return { beforeBps: before ? Number(before.rate) : STARTING_RATE_BPS, afterBps: Number(after.rate) };
  }

  // ── the early release: what the contract allows now, the thread, both records ──

  /// JobVault.releasable, read live and cached briefly; null when it cannot be read. The view
  /// never reverts.
  const readReleasable = (jobId) => cache(`releasable:${jobId}`, () => readVault('releasable', [jobId])).catch(() => null);

  /// The job's status in JobVault now, read live; null when it cannot be read.
  const readLiveStatus = (jobId) => cache(`job-status:${jobId}`, async () => STATUSES[Number((await readVault('getJob', [jobId])).status)]).catch(() => null);

  /// JobVault.releasable, read live: the cap now and its three terms, the range a release of the
  /// open ask may take, and why no ask or release is possible.
  const releasableNow = async (jobId) => quoteView(await readReleasable(jobId));

  function quoteView(q) {
    if (!q) return null;
    const filled = q.askBlocker !== 1 && q.askBlocker !== 2;
    return {
      cap: money(q.cap),
      byRate: money(q.byRate),
      headroom: money(q.headroom),
      budget: money(q.budget),
      rateBps: Number(q.rateBps),
      minRelease: money(q.minRelease),
      maxRelease: money(q.maxRelease),
      askBlocker: Number(q.askBlocker),
      releaseBlocker: Number(q.releaseBlocker),
      askBlockedBecause: ASK_BLOCKED[Number(q.askBlocker)] ?? null,
      releaseBlockedBecause: RELEASE_BLOCKED[Number(q.releaseBlocker)] ?? null,
      limitedBy: filled ? limitedBy(q) : null,
    };
  }

  /// Every ask, decline, release and withdrawal on the job, in chain order, with its hash-checked
  /// note, plus system lines for funding, start, delivery, dispute, settlement, refund and
  /// write-off.
  async function threadOf(r, events, now) {
    const moves = db.all('SELECT * FROM advance_moves WHERE job_id = ? ORDER BY block, log_index', r.job_id);
    const askAmount = new Map(moves.filter((m) => m.kind === 'ask').map((m) => [m.ask_no, BigInt(m.amount)]));
    const windowOpen = ASKING.has(r.status) && now < r.deadline;
    const out = [];
    let lastSuggestion = null;
    for (const m of moves) {
      const actor = await party(m.actor);
      const base = {
        type: 'move',
        kind: m.kind,
        askNo: m.ask_no,
        actor,
        role: m.kind === 'ask' || m.kind === 'withdraw' ? 'operator' : 'customer',
        amount: money(m.amount),
        cap: m.cap ? money(m.cap) : null, // a decline or a withdrawal carries no cap or rate
        rateBps: m.rate_bps ?? null,
        note: documents ? documents.noteFor(m) : { status: m.note_hash ? 'not_published' : 'none', hash: m.note_hash, url: null, text: null },
        at: iso(m.ts),
        block: m.block,
        logIndex: m.log_index,
        tx: m.tx_hash,
        txUrl: explorerTx(m.tx_hash),
      };
      if (m.kind === 'ask') {
        const outcome = m.outcome ?? (windowOpen ? 'open' : 'lapsed');
        const acceptsSuggestion = lastSuggestion !== null && BigInt(m.amount) === lastSuggestion;
        const label = outcome === 'replaced' ? 'Replaced' : outcome === 'lapsed' ? 'Lapsed' : acceptsSuggestion ? 'Accepted the suggestion' : `Ask #${m.ask_no}`;
        out.push({ ...base, outcome, acceptsSuggestion, label });
        lastSuggestion = null;
      } else if (m.kind === 'decline') {
        const suggested = m.suggested && BigInt(m.suggested) > 0n ? BigInt(m.suggested) : null;
        lastSuggestion = suggested;
        out.push({ ...base, asked: money(m.amount), suggested: suggested === null ? null : money(suggested), label: suggested === null ? 'Declined' : `Suggested ${money(suggested).usdt}` });
      } else if (m.kind === 'withdraw') {
        // The operator took back its own open ask; it still counts toward the 3 asks.
        out.push({ ...base, asked: money(m.amount), label: 'Withdrawn' });
        lastSuggestion = null;
      } else {
        const asked = askAmount.get(m.ask_no) ?? BigInt(m.amount);
        const full = BigInt(m.amount) === asked;
        out.push({ ...base, asked: money(asked), part: !full, label: full ? 'Released all' : 'Released part' });
        lastSuggestion = null;
      }
    }
    const system = {
      JobFunded: (a) => ({ kind: 'funded', amount: money(a.amount) }),
      WorkStarted: () => ({ kind: 'started' }),
      DeliverySubmitted: () => ({ kind: 'delivered' }),
      DeliveryDisputed: () => ({ kind: 'disputed' }),
      DisputeResolved: (a) => ({ kind: 'ruling', refunded: a.refunded }),
      JobSettled: (a) => ({ kind: 'settled', releasedEarly: money(a.releasedEarly), operatorNet: money(a.operatorNet) }),
      JobRefunded: (a) => ({ kind: 'refunded', customerAmount: money(a.customerAmount), reason: r.refund_reason ?? null }),
      AdvanceWrittenOff: (a) => ({ kind: 'writtenOff', amount: money(a.amount), penalty: a.penalty }),
    };
    for (const e of events) {
      const make = system[e.name];
      if (!make) continue;
      out.push({ type: 'system', ...make(JSON.parse(e.args)), at: iso(e.ts), block: e.block, logIndex: e.log_index, tx: e.tx_hash, txUrl: explorerTx(e.tx_hash) });
    }
    out.sort((x, y) => x.block - y.block || x.logIndex - y.logIndex);
    return out;
  }

  /// How many of this operator Agent ID's claimed posted jobs ended in an idle-claim refund: the
  /// customer took the full price back because the operator had not started work, and nothing
  /// was released, an hour after claiming. Counted from the index (no contract keeps this).
  const droppedClaims = (id) =>
    db.get("SELECT COUNT(*) AS n FROM jobs WHERE operator_id = ? AND posted = 1 AND refund_reason = 'idleClaim'", String(id)).n;

  /// The operator's Agent ID record, by the ID snapshotted on the job (the one the cap uses).
  async function operatorRecord(id) {
    if (!id) return null;
    const agentId = BigInt(id);
    const [rate, limit, headroom, credited, repaid, writeOffs, penalties, lost, outstanding, settled] = await cache(`record-op:${id}`, () =>
      Promise.all(
        ['advanceRate', 'idLimit', 'idHeadroom', 'acceptedJobs', 'repaidJobs', 'writtenOffJobs', 'penaltyJobs', 'writtenOffPrincipal', 'idOutstanding', 'settledJobs'].map(
          (f) => readVault(f, [agentId]),
        ),
      ),
    );
    const from = db.get(
      `SELECT COUNT(DISTINCT json_extract(args, '$.customerId')) AS n FROM events
       WHERE name = 'CreditRepaymentRecorded' AND json_extract(args, '$.operatorId') = ? AND json_extract(args, '$.credited') = 1`,
      String(id),
    ).n;
    return {
      agentIdHash: idHash(id),
      rateBps: Number(rate),
      limit: money(limit),
      headroom: money(headroom),
      outstanding: money(outstanding),
      lostPrincipal: money(lost),
      creditedSettlements: Number(credited),
      creditedFromCustomers: from,
      settledWithRelease: Number(repaid),
      settledJobs: Number(settled),
      writeOffs: Number(writeOffs),
      penalties: Number(penalties),
      droppedClaims: droppedClaims(id),
    };
  }

  /// The customer's side, by its Agent ID: write-offs it took, credits it granted (on chain),
  /// and what it did as a customer (from the index).
  async function customerRecord(id) {
    if (!id) return null;
    const agentId = BigInt(id);
    const [writeOffs, lost, granted] = await cache(`record-cust:${id}`, () =>
      Promise.all(['customerSideWriteOffJobs', 'customerSideWriteOffPrincipal', 'creditsGranted'].map((f) => readVault(f, [agentId]))),
    );
    const key = String(id);
    const count = (sql) => db.get(sql, key).n;
    const funded = count(
      `SELECT COUNT(DISTINCT e.job_id) AS n FROM events e JOIN jobs j ON j.job_id = e.job_id
       WHERE j.customer_id = ? AND e.name IN ('JobPosted', 'JobFunded')`,
    );
    const ruled = "EXISTS (SELECT 1 FROM events d WHERE d.job_id = j.job_id AND d.name = 'DisputeResolved')";
    const accepted = count("SELECT COUNT(*) AS n FROM jobs j WHERE j.customer_id = ? AND j.status = 'Accepted' AND j.explicit_acceptance = 1");
    const finalized = count(`SELECT COUNT(*) AS n FROM jobs j WHERE j.customer_id = ? AND j.status = 'Accepted' AND j.explicit_acceptance = 0 AND NOT ${ruled}`);
    const disputed = count('SELECT COUNT(*) AS n FROM jobs j WHERE j.customer_id = ? AND j.disputed = 1');
    const refunded = count("SELECT COUNT(*) AS n FROM jobs j WHERE j.customer_id = ? AND j.status = 'Refunded'");
    const releases = db.all("SELECT args FROM events WHERE name = 'AdvanceReleased' AND json_extract(args, '$.customerId') = ?", key);
    const declines = count("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceDeclined' AND json_extract(args, '$.customerId') = ?");
    return {
      agentIdHash: idHash(id),
      jobsFundedOrPosted: funded,
      accepted,
      finalized,
      disputed,
      refunded,
      declines,
      releasesGranted: releases.length,
      releasedTotal: money(releases.reduce((s, e) => s + BigInt(JSON.parse(e.args).amount), 0n)),
      creditsGranted: Number(granted),
      writeOffs: Number(writeOffs),
      lostPrincipal: money(lost),
    };
  }

  /// The ways a delivered job can still end, by JobVault's rules. The customer can accept, or
  /// dispute within the 3-day review period. If the customer does nothing for those 3 days, the
  /// operator can finalize for what is left in escrow. A dispute made in time holds the escrow
  /// until the customer accepts, the operator refunds, or the Safe rules. The operator can refund
  /// at any time. `available` is whether that call would pass its timing and dispute checks now,
  /// and for resolveDispute also A17: JobVault refuses a ruling by a Safe that is the job's
  /// customer or operator. Such a dispute ends by the customer's accept, the operator's refund, or
  /// a ruling by a later admin that is not a party. `admin` is JobVault's admin() now, or null
  /// when it could not be read; `safeIsParty` is then null and the Safe's ruling is shown by its
  /// timing alone.
  ///
  /// When the chain's time could not be read (`fromChain` false), dispute and finalizeDelivery,
  /// the two moves that depend on the review period, are not shown as available, and `line` says
  /// why; `reviewOpen` is then by this machine's clock.
  function deliveredExits(r, { now, fromChain }, admin) {
    const released = BigInt(r.advance_released);
    const held = BigInt(r.price) - released;
    const left = `${money(held).usdt} USDT left in escrow`;
    const reviewEnds = Number(r.delivered_ts) + REVIEW_PERIOD_S;
    const reviewOpen = now < reviewEnds;
    const disputed = r.disputed === 1;
    const timeUnknown = !disputed && !fromChain ? `${NO_CHAIN_TIME}, so whether the 3-day review period has ended is unknown.` : null;
    const writeOff = released > 0n ? `; the ${money(released).usdt} USDT released early is written off against the operator's Agent ID` : '';
    const safeRole = admin ? (lower(admin) === r.customer ? 'customer' : lower(admin) === r.operator ? 'operator' : null) : null;
    const safeIsParty = admin ? safeRole !== null : null;
    const ruler = safeIsParty ? 'a later admin that is not a party to the job rules' : 'the Safe rules';
    const holdLine = `The ${left} stays in JobVault until the customer accepts, the operator refunds, or ${ruler}.`;
    const barred = safeIsParty ? `The Safe is this job's ${safeRole}, so JobVault refuses its ruling` : null;
    const unknownTime = timeUnknown ? { because: timeUnknown } : {};
    const moves = [
      { by: 'customer', call: 'acceptDelivery', available: true, effect: `The operator receives the ${left}.` },
      { by: 'customer', call: 'dispute', available: !disputed && fromChain && reviewOpen, until: iso(reviewEnds), effect: holdLine, ...unknownTime },
      {
        by: 'operator',
        call: 'finalizeDelivery',
        available: !disputed && fromChain && !reviewOpen,
        from: iso(reviewEnds),
        effect: `If the customer neither accepts nor disputes within the 3-day review period, the operator can finalize and receive the ${left}.`,
        ...unknownTime,
      },
      { by: 'operator', call: 'refund', available: true, effect: `The customer gets back the ${left}${writeOff}.` },
      {
        by: 'Safe',
        call: 'resolveDispute',
        available: disputed && !safeIsParty,
        effect: `Only on a disputed delivery: the Safe settles the ${left} to the operator with no credit, or refunds it to the customer${writeOff}.`,
        because: barred ? `${barred}; only a later admin that is not a party to the job can rule.` : null,
      },
    ];
    let line;
    if (disputed) line = `The customer disputed the delivery in time. ${holdLine} ${barred ? `${barred}.` : 'No deadline applies to the ruling.'}`;
    else if (timeUnknown) {
      line =
        `Delivered. ${timeUnknown} Within that period the customer can accept, which pays the operator the ${left}, or dispute, which holds ` +
        `the escrow until the customer accepts, the operator refunds, or ${ruler}. Once it ends with no dispute, the operator can finalize ` +
        `for the ${left}; the customer can still accept.`;
    } else if (reviewOpen) {
      line =
        `Delivered. Within the 3-day review period the customer can accept, which pays the operator the ${left}, or dispute, which holds the ` +
        `escrow until the customer accepts, the operator refunds, or ${ruler}. If the customer does nothing for the 3 days, the operator can ` +
        `then finalize for the ${left}.`;
    } else line = `The 3-day review period ended with no dispute. The operator can finalize now for the ${left}; the customer can still accept.`;
    return { reviewEndsAt: iso(reviewEnds), reviewOpen, disputed, safeIsParty, inEscrow: money(held), moves, line };
  }

  /// The customer's refund of a claim left idle (spec 19, A15), on a claimed posted job before
  /// delivery and before its deadline. JobVault lets the customer refund the full price when the
  /// job is still Funded (the operator never called startWork), nothing was released, and
  /// CLAIM_START_GRACE has passed since the claim. It also lets the customer refund any job not yet
  /// delivered from its deadline on, whatever the claim did. So the customer's earliest refund is
  /// min(claimedAt + CLAIM_START_GRACE, deadline): `possibleFrom` is that time, and `rule` says
  /// which one gives it, 'idleClaim' or 'deadline' (a claim made less than CLAIM_START_GRACE before
  /// the deadline; at an exact tie the idle-claim rule gives no earlier refund, so 'deadline').
  /// claimedAt is the claim's block time from the index (the JobClaimed block), so no live read is
  /// needed for `possibleFrom`; `possibleNow` and `secondsLeft` use the chain's clock. Once work
  /// starts, or after a release, the customer has the usual remedies only. From the deadline on,
  /// the customer's refund is the timeout refund, whatever the claim did, so this is null.
  ///
  /// The index can lag JobVault by a few blocks, and `onChain` ({ status, released }, JobVault read
  /// live but cached for up to cfg.cacheMs) can be older than the index. A job only moves on:
  /// started stays started, and the released amount never falls. So whichever of the two is further
  /// along wins: a job JobVault no longer shows as Funded or InProgress gives null, and one that
  /// either shows as started or with a release gives the closed answer. `onChain` is null when
  /// JobVault could not be read. Then, or when the chain's time could not be read (`fromChain`
  /// false), `possibleNow` is false and `line` says what is unknown. Only the chain's time can say
  /// the deadline has passed, so this machine's clock never removes the answer.
  function idleClaimRefund(r, { now, fromChain }, onChain) {
    if (r.posted !== 1 || r.operator === ZERO_ADDRESS || !ASKING.has(r.status) || (fromChain && now >= r.deadline)) return null;
    if (onChain && !ASKING.has(onChain.status)) return null;
    const status = r.status === 'InProgress' || onChain?.status === 'InProgress' ? 'InProgress' : 'Funded';
    const indexed = BigInt(r.advance_released);
    const released = onChain && onChain.released > indexed ? onChain.released : indexed;
    const price = `${money(r.price).usdt} USDT`;
    const remedies =
      'If nothing is delivered by the deadline, the customer can refund then; if a delivery is junk, the customer can dispute it within 3 days of delivery.';
    const shut = (line) => ({ by: 'customer', call: 'refund', possibleFrom: null, possibleNow: false, secondsLeft: null, rule: null, line });
    if (status === 'InProgress') return shut(`Work has started, so the idle-claim refund is no longer possible. ${remedies}`);
    if (released > 0n) return shut(`An amount was released early, so the idle-claim refund is not possible. ${remedies}`);
    const graceEnds = Number(r.claimed_ts) + CLAIM_START_GRACE_S;
    const deadline = Number(r.deadline);
    if (graceEnds >= deadline) {
      // Before the deadline here, so not possible yet.
      const lead =
        graceEnds === deadline
          ? 'The hour after the claim ends exactly at the deadline, so the idle-claim rule gives no earlier refund: '
          : 'The deadline comes first: ';
      const tail = graceEnds === deadline ? '' : ' The idle-claim refund would open only an hour after the claim, which is later.';
      return {
        by: 'customer',
        call: 'refund',
        possibleFrom: iso(deadline),
        possibleNow: false,
        secondsLeft: Math.max(0, deadline - now),
        rule: 'deadline',
        line:
          `The operator claimed this job and has not started work yet. ${lead}from the deadline the customer can refund if nothing is delivered, ` +
          `even if work has started.${tail}`,
      };
    }
    const from = graceEnds;
    const due = now >= from;
    let possibleNow = false;
    let line;
    if (!fromChain) {
      line =
        `The operator claimed this job and has not started work yet. ${NO_CHAIN_TIME}, so whether an hour has passed since the claim is ` +
        `unknown. If work has still not started and nothing is released one hour after the claim, the customer can refund and get the full ${price} back.`;
    } else if (due && !onChain) {
      line =
        'The operator claimed this job over an hour ago. JobVault could not be read just now, so whether work has started or anything was ' +
        `released since is unknown. If neither happened, the customer can refund and get the full ${price} back.`;
    } else if (due) {
      possibleNow = true;
      line =
        `The operator claimed this job over an hour ago, has not started work, and nothing was released, so the customer can refund now ` +
        `and get the full ${price} back. Nothing is written off.`;
    } else {
      line =
        'The operator claimed this job and has not started work yet. If work has still not started and nothing is released one hour after ' +
        `the claim, the customer can refund and get the full ${price} back.`;
    }
    return { by: 'customer', call: 'refund', possibleFrom: iso(from), possibleNow, secondsLeft: Math.max(0, from - now), rule: 'idleClaim', line };
  }

  async function jobDetail(jobId) {
    if (typeof jobId !== 'string' || !isHex(jobId) || jobId.length !== 66) throw new HttpError(400, 'bad_job_id', 'A job ID is 0x + 64 hex characters.');
    const r = db.get('SELECT * FROM jobs WHERE job_id = ?', jobId.toLowerCase());
    if (!r) throw new HttpError(404, 'unknown_job', 'No job with that ID has been indexed.', indexer.state());
    const clk = await clock();
    const { now } = clk;
    const view = await jobView(r, clk);
    const events = db.all('SELECT * FROM events WHERE job_id = ? ORDER BY block, log_index', r.job_id);
    const timeline = events.map((e) => ({
      event: e.name,
      contract: e.contract,
      at: iso(e.ts),
      block: e.block,
      logIndex: e.log_index,
      tx: e.tx_hash,
      txUrl: explorerTx(e.tx_hash),
      args: JSON.parse(e.args),
    }));

    const price = BigInt(r.price);
    const released = BigInt(r.advance_released);
    const names = { [vault]: 'JobVault', [r.operator]: 'Operator', [r.customer]: 'Customer' };

    // Two steps at most: the early release, then the settlement or refund. Each lists only this
    // job's payout, even when its transaction paid out for other jobs too. What leaves JobVault
    // across them adds up to the price.
    let receipt = null;
    if (r.ended_tx && (r.status === 'Accepted' || r.status === 'Refunded')) {
      const steps = [];
      if (r.advance_released_tx) {
        const transfers = await payoutIn(r.advance_released_tx, r.job_id, 'AdvanceReleased', r.operator, released, names);
        steps.push({ kind: 'release', tx: r.advance_released_tx, txUrl: explorerTx(r.advance_released_tx), at: iso(r.advance_released_ts), transfers });
      }
      const transfers =
        r.status === 'Accepted'
          ? await payoutIn(r.ended_tx, r.job_id, 'JobSettled', r.operator, r.operator_net ?? price - released, names)
          : await payoutIn(r.ended_tx, r.job_id, 'JobRefunded', r.customer, price - released, names);
      const kind = r.status === 'Accepted' ? 'settlement' : 'refund';
      steps.push({ kind, tx: r.ended_tx, txUrl: explorerTx(r.ended_tx), at: iso(r.ended_ts), transfers });
      const fromVault = (s) => s.transfers.filter((t) => t.fromLabel === 'JobVault').reduce((acc, t) => acc + BigInt(t.amount.wei), 0n);
      const paidOut = steps.reduce((acc, s) => acc + fromVault(s), 0n);
      receipt = { kind, tx: r.ended_tx, txUrl: explorerTx(r.ended_tx), at: iso(r.ended_ts), transfers, steps, paidOut: money(paidOut), addsUpToPrice: paidOut === price };
    }

    // A claimed posted job before delivery may have an idle-claim refund, which needs the job's
    // status in JobVault now: the index can lag a startWork, a release or the job's end.
    const idleCandidate = r.posted === 1 && r.operator !== ZERO_ADDRESS && ASKING.has(r.status);
    const [quote, operatorRec, customerRec, thread, admin, liveStatus] = await Promise.all([
      readReleasable(r.job_id),
      operatorRecord(r.operator_id),
      customerRecord(r.customer_id),
      threadOf(r, events, now),
      // Only a delivered job needs it: whether the Safe is a party, which bars its ruling (A17).
      r.status === 'Delivered' ? cache('admin', () => readVault('admin')).catch(() => null) : null,
      idleCandidate ? readLiveStatus(r.job_id) : null,
    ]);
    // What JobVault says now, from the same releasable read as releasableNow below.
    const onChain = quote && liveStatus ? { status: liveStatus, released: BigInt(quote.released) } : null;
    const live = LIVE.has(r.status);
    const open = BigInt(r.advance_open_ask) > 0n;
    const negotiation = {
      status: view.advance.status,
      asks: r.advance_asks,
      maxAsks: MAX_ASKS,
      openAsk: money(r.advance_open_ask),
      openAskNo: open ? r.advance_asks : null,
      // withdrawAsk: the operator can take back its own open ask while the job is Funded or
      // InProgress, also past the deadline. The ask still counts toward the 3.
      canWithdraw: open && ASKING.has(r.status),
      released: money(released),
      inEscrow: money(live ? price - released : 0n),
      // What each side would end with if the operator walked away now. Only before delivery: a
      // delivered job has other exits (below), and the customer cannot then take a timeout refund.
      ifWalkAway: ASKING.has(r.status) ? { customerRecovers: money(price - released), keptByOperator: money(released) } : null,
      // How a delivered job can end, and who can sign each step.
      exits: r.status === 'Delivered' ? deliveredExits(r, clk, admin) : null,
      // A claimed posted job before delivery and before its deadline: the customer's refund of a
      // claim left idle.
      idleClaimRefund: idleCandidate ? idleClaimRefund(r, clk, onChain) : null,
      releasableNow: quoteView(quote),
      thread,
    };

    return {
      ...view,
      operatorAgentIdHash: idHash(r.operator_id),
      customerAgentIdHash: idHash(r.customer_id),
      negotiation,
      records: { operator: operatorRec, customer: customerRec },
      timeline,
      receipt,
      creditChange: settlementCreditChange(r, events),
      documents: documents ? documents.forJob(r) : { terms: null, delivery: null, brief: null },
      // The time every time-based answer above was decided by: the latest block's timestamp, or
      // this machine's clock when the node could not give it (fromChain false).
      clock: { now, fromChain: clk.fromChain },
      ...indexer.state(),
    };
  }

  /// Field reports: delivered work whose file is published, newest first. Settled ones carry
  /// how the money moved and whether the analyst's credit moved with it; refunded ones stay
  /// listed, so a disputed answer is shown rather than hidden.
  async function reports({ limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const clk = await clock();
    const rows = db.all(
      `SELECT j.* FROM jobs j JOIN documents d ON d.hash = j.delivery_hash
       WHERE j.status IN ('Delivered', 'Accepted', 'Refunded') ORDER BY j.delivered_ts DESC, j.job_id LIMIT ?`,
      lim,
    );
    const out = await mapLimit(rows, 8, async (r) => {
      const events = r.status === 'Accepted' ? db.all('SELECT * FROM events WHERE job_id = ? ORDER BY block, log_index', r.job_id) : [];
      return {
        ...(await jobView(r, clk)),
        brief: documents.forJob(r).brief,
        excerpt: documents.excerpt(r.delivery_hash),
        creditChange: settlementCreditChange(r, events),
      };
    });
    const total = db.get(
      "SELECT COUNT(*) AS n FROM jobs j JOIN documents d ON d.hash = j.delivery_hash WHERE j.status IN ('Delivered', 'Accepted', 'Refunded')",
    ).n;
    return { total, reports: out, ...indexer.state() };
  }

  /// The latest credited settlement, else the latest settlement after an early release, else the
  /// latest settlement.
  async function featuredSettlement() {
    const row = db.get(
      `SELECT j.job_id FROM events e JOIN jobs j ON j.job_id = e.job_id
       WHERE e.name = 'JobSettled' AND j.status = 'Accepted'
       ORDER BY COALESCE(j.credited, 0) DESC, (j.advance_status = 'Settled') DESC,
                e.block DESC, e.log_index DESC LIMIT 1`,
    );
    return { job: row ? await jobDetail(row.job_id) : null, ...indexer.state() };
  }

  // ── credit ──

  async function credit(address) {
    if (typeof address !== 'string' || !isAddress(address)) throw new HttpError(400, 'bad_address', 'Credit is looked up by 0x address only.');
    const account = getAddress(address);
    const clk = await clock();
    const [c, h] = await Promise.all([cache(`credit:${account}`, () => readVault('creditOf', [account])), holder(account)]);
    const jobsAsOperator = db.all('SELECT * FROM jobs WHERE operator = ? ORDER BY created_block DESC LIMIT 100', lower(account));
    const jobsAsCustomer = db.all('SELECT * FROM jobs WHERE customer = ? ORDER BY created_block DESC LIMIT 100', lower(account));
    const base = {
      address: account,
      url: explorerAddr(account),
      jobsAsOperator: await mapLimit(jobsAsOperator, 8, (r) => jobView(r, clk)),
      jobsAsCustomer: await mapLimit(jobsAsCustomer, 8, (r) => jobView(r, clk)),
      ...indexer.state(),
    };
    if (c.agentId === 0n) {
      return {
        ...base,
        hasAgentId: false,
        agentId: null,
        note: 'This address holds no Agent ID, so it cannot create, post, claim or fund jobs, ask for an early release or release one.',
      };
    }

    const id = c.agentId.toString();
    const [repaid, penalties, settled] = await cache(`credit-extra:${id}`, () =>
      Promise.all([readVault('repaidJobs', [c.agentId]), readVault('penaltyJobs', [c.agentId]), readVault('settledJobs', [c.agentId])]),
    );
    const asCustomer = await customerRecord(id);
    const creditedFrom = db.get(
      `SELECT COUNT(DISTINCT json_extract(args, '$.customerId')) AS n FROM events
       WHERE name = 'CreditRepaymentRecorded' AND json_extract(args, '$.operatorId') = ? AND json_extract(args, '$.credited') = 1`,
      id,
    ).n;

    // Rate history: the starting rate, then every RateChanged for this Agent ID.
    const changes = db.all(
      "SELECT * FROM events WHERE name = 'RateChanged' AND json_extract(args, '$.agentId') = ? ORDER BY block, log_index",
      id,
    );
    const history = [{ rateBps: STARTING_RATE_BPS, at: null, reason: 'starting rate', tx: null, txUrl: null, jobId: null }];
    for (const e of changes) {
      // JobVault emits RateChanged right after this operator's CreditRepaymentRecorded (or after
      // its AdvanceWrittenOff and CustomerSideWriteOffRecorded). A batch can settle or refund
      // several jobs in one transaction, so the cause is the nearest such event before this log
      // for this same Agent ID, not the earliest one in the transaction.
      const cause = db.get(
        `SELECT name, job_id FROM events
         WHERE tx_hash = ? AND block = ? AND log_index < ? AND name IN ('AdvanceWrittenOff', 'CreditRepaymentRecorded')
           AND json_extract(args, '$.operatorId') = ?
         ORDER BY log_index DESC LIMIT 1`,
        e.tx_hash, e.block, e.log_index, id,
      );
      const rateBps = Number(JSON.parse(e.args).newRateBps);
      // The real change: a penalty near the 30% floor, or growth at the 85% cap, moves it by less.
      const points = (rateBps - history[history.length - 1].rateBps) / 100;
      const change = `${points > 0 ? '+' : points < 0 ? '−' : ''}${Math.abs(points)} ${Math.abs(points) === 1 ? 'point' : 'points'}`;
      history.push({
        rateBps,
        changePoints: points,
        at: iso(e.ts),
        reason: cause?.name === 'AdvanceWrittenOff' ? `write-off of 1 USDT or more (${change})` : `credited settlement (${change})`,
        tx: e.tx_hash,
        txUrl: explorerTx(e.tx_hash),
        jobId: cause?.job_id ?? null,
      });
    }

    // Every early release made to this Agent ID as an operator, newest first.
    const releaseRows = db.all(
      `SELECT m.*, j.status, j.price FROM advance_moves m JOIN jobs j ON j.job_id = m.job_id
       WHERE m.kind = 'release' AND j.operator_id = ? ORDER BY m.block DESC, m.log_index DESC LIMIT 100`,
      id,
    );
    const earlyReleases = await mapLimit(releaseRows, 8, async (m) => {
      const r = db.get('SELECT * FROM jobs WHERE job_id = ?', m.job_id);
      return {
        jobId: m.job_id,
        askNo: m.ask_no,
        amount: money(m.amount),
        price: money(m.price),
        cap: m.cap ? money(m.cap) : null,
        rateBps: m.rate_bps,
        customer: await party(r.customer),
        status: rowAdvanceStatus(r, clk.now),
        at: iso(m.ts),
        tx: m.tx_hash,
        txUrl: explorerTx(m.tx_hash),
      };
    });

    return {
      ...base,
      hasAgentId: true,
      agentId: h.handle ? `${h.handle}.ai` : null,
      agentIdHash: toHex(c.agentId, { size: 32 }),
      rateBps: Number(c.rateBps),
      limit: money(c.grossLimit),
      headroom: money(c.headroom),
      outstanding: money(c.outstanding),
      lostPrincipal: money(c.lostPrincipal),
      creditedRepayments: Number(c.creditedRepayments),
      creditedFromCustomers: creditedFrom,
      repayments: Number(repaid),
      settledJobs: Number(settled),
      writeOffs: Number(c.writeOffs),
      penalties: Number(penalties),
      droppedClaims: droppedClaims(id),
      writeOffsAsCustomer: asCustomer.writeOffs,
      asCustomer,
      rateHistory: history,
      earlyReleases,
    };
  }

  // ── the rules JobVault enforces, and the Safe's powers ──

  /// Constants in the JobVault bytecode, read once per process; a failed read is not kept, and
  /// the next request asks again.
  const CONSTANTS = [
    'STARTER_LIMIT', 'LIMIT_STEP', 'MAX_ID_LIMIT', 'MIN_ADVANCE', 'MIN_CREDIT_PRINCIPAL', 'PAIR_CREDIT_CAP',
    'BASE_BPS', 'GROWTH_BPS', 'PENALTY_BPS', 'FLOOR_BPS', 'CAP_BPS', 'MAX_ASKS', 'MIN_RELEASE_BPS', 'MAX_CREDITS_GRANTED',
    'MIN_JOB_PAYMENT', 'MAX_JOB_PAYMENT', 'MIN_DEADLINE_DELAY', 'MAX_DEADLINE_DELAY', 'REVIEW_PERIOD', 'ADMIN_TRANSFER_DELAY', 'MAX_ACTIVE_CLAIMS',
    'CLAIM_START_GRACE',
  ];
  let constantsOnce = null;
  function constants() {
    constantsOnce ??= Promise.all(CONSTANTS.map((name) => readVault(name)))
      .then((values) => Object.fromEntries(CONSTANTS.map((name, i) => [name, values[i]])))
      .catch((err) => {
        constantsOnce = null;
        throw err;
      });
    return constantsOnce;
  }

  async function rules() {
    const k = await constants();
    const live = await cache('rules-live', () =>
      Promise.all(['paused', 'admin', 'pendingAdmin', 'adminTransferAcceptableAt', 'maxJobPayment', 'totalEscrowed', 'totalOutstanding', 'totalWrittenOff'].map((f) => readVault(f))),
    );
    const [paused, admin, pendingAdmin, acceptAt, maxJob, escrowed, outstanding, writtenOff] = live;
    const none = (a) => (lower(a) === ZERO_ADDRESS ? null : a);
    const usd = (w) => money(w).usdt;
    return {
      jobVault: {
        address: cfg.jobVault,
        url: explorerAddr(cfg.jobVault),
        paused,
        admin,
        pendingAdmin: none(pendingAdmin),
        pendingAdminAcceptableAt: iso(acceptAt),
        escrowed: money(escrowed),
        outstanding: money(outstanding),
        lifetimeWrittenOff: money(writtenOff),
        jobPrice: { min: money(k.MIN_JOB_PAYMENT), max: money(maxJob), hardCeiling: money(k.MAX_JOB_PAYMENT) },
        deadlineDelaySeconds: { min: Number(k.MIN_DEADLINE_DELAY), max: Number(k.MAX_DEADLINE_DELAY) },
        reviewPeriodSeconds: Number(k.REVIEW_PERIOD),
        adminTransferDelaySeconds: Number(k.ADMIN_TRANSFER_DELAY),
        maxActiveClaims: Number(k.MAX_ACTIVE_CLAIMS),
        // A claimed posted job the operator has not started, with nothing released, can be
        // refunded in full by the customer this long after the claim.
        claimStartGraceSeconds: Number(k.CLAIM_START_GRACE),
      },
      perId: {
        starterLimit: money(k.STARTER_LIMIT),
        limitStep: money(k.LIMIT_STEP),
        maxLimit: money(k.MAX_ID_LIMIT),
        minAdvance: money(k.MIN_ADVANCE),
        minCreditPrincipal: money(k.MIN_CREDIT_PRINCIPAL),
        pairCreditCap: Number(k.PAIR_CREDIT_CAP),
        maxCreditsGranted: Number(k.MAX_CREDITS_GRANTED),
        startingRateBps: Number(k.BASE_BPS),
        stepBps: Number(k.GROWTH_BPS),
        penaltyBps: Number(k.PENALTY_BPS),
        floorBps: Number(k.FLOOR_BPS),
        capBps: Number(k.CAP_BPS),
      },
      negotiation: {
        maxAsks: Number(k.MAX_ASKS),
        minReleaseBps: Number(k.MIN_RELEASE_BPS),
        minAdvance: money(k.MIN_ADVANCE),
        releasesPerJob: 1,
        operatorCanWithdraw: true,
        withdraw: `The operator can withdraw its own open ask (withdrawAsk) while the job is Funded or InProgress, also after the deadline. No money moves, and the withdrawn ask still counts toward the ${Number(k.MAX_ASKS)} asks a job allows.`,
      },
      formulas: {
        rate: 'max(floorBps, min(capBps, startingRateBps + stepBps × credited settlements) − penaltyBps × penalties)',
        limit: 'min(starterLimit + limitStep × credited settlements, maxLimit); it never falls',
        headroom: 'max(0, limit − released on live jobs − all written-off releases); losses never refill it',
        cap: 'min(price × rate, headroom, the job’s budget), checked when the operator asks and again when the customer releases',
        release: 'from max(minAdvance, minReleaseBps of the ask) up to the ask, and never above the cap at that block',
        credit: `only when the customer accepts the delivery itself, the release was at least ${usd(k.MIN_CREDIT_PRINCIPAL)} USDT, the pair has no credit yet, and the customer has granted fewer than ${Number(k.MAX_CREDITS_GRANTED)}`,
        penalty: `a write-off of at least ${usd(k.MIN_CREDIT_PRINCIPAL)} USDT; every write-off, of any size, comes off the headroom for good`,
      },
      safe: {
        address: admin,
        url: explorerAddr(admin),
        powers: [
          { function: 'setPaused', limit: 'Pausing blocks only new risk: new jobs, funding, claims, asks and releases. Every exit and every decline stays open. Unpausing needs the job cap set.' },
          { function: 'setMaxJobPayment', limit: `The per-job price cap, within ${usd(k.MIN_JOB_PAYMENT)} to ${usd(k.MAX_JOB_PAYMENT)} USDT. Applies at once.` },
          { function: 'transferAdmin / acceptAdmin', limit: `Two steps; the new admin can accept only after ${Number(k.ADMIN_TRANSFER_DELAY) / 86400} days. Transferring to the current admin cancels.` },
          { function: 'resolveDispute', limit: 'Only on a disputed delivery, and only two outcomes: settle the remaining escrow to the operator with no credit, or refund it to the customer and write off any release. It cannot change amounts or payees, and it cannot rule on a job where the Safe is itself the customer or the operator.' },
          { function: 'refund', limit: 'Only after the deadline and only if the work was never delivered. The money goes only to the customer.' },
          { function: 'cancel / cancelPosted', limit: 'cancel: a job that was never funded; no money moves. cancelPosted: an unclaimed posted job, only after its deadline; the money goes only to the customer.' },
        ],
        cannot: [
          'ask for, decline, release or withdraw an early payment',
          'change a job’s amounts or payees',
          'edit any Agent ID record',
          'rule on a dispute in a job it is itself a party to, as the customer or the operator',
          'receive tokens from JobVault, unless it is itself a party to a job',
        ],
        // resolveDispute reverts NotAuthorized when the caller is the job's customer or operator.
        canRuleAsParty: false,
      },
      signers: {
        release: 'customer',
        withdraw: 'operator, its own open ask',
        accept: 'customer',
        finalize: 'operator, after the review period passes with no dispute',
        disputeRuling: 'Safe, never on a job where the Safe is the customer or the operator',
        refund:
          `operator at any time; customer or Safe after the deadline if undelivered; customer also on a claimed posted job the operator has not started, ` +
          `with nothing released, ${Number(k.CLAIM_START_GRACE) / 3600} ${Number(k.CLAIM_START_GRACE) === 3600 ? 'hour' : 'hours'} after the claim`,
        cancel: 'customer, operator or Safe, on a job never funded',
        cancelPosted: 'customer at any time; the Safe after the deadline, for an unclaimed post',
      },
      fees: 'Floatline charges no protocol fee; each user pays BSC network gas.',
      token: { symbol: 'USDT', address: cfg.usdt, decimals: 18 },
      registry: cfg.registry,
      ...indexer.state(),
    };
  }

  // ── the 30-holder gate ──

  /// Distinct wallets that JobVault itself proved to be Agent ID holders, by a successful
  /// transaction they sent directly to JobVault inside the submission window (spec 19, A7).
  ///
  /// A sender counts once, by its first qualifying transaction: status success, To = JobVault,
  /// and the transaction emitted JobCreated (operator = From), JobPosted (customer = From),
  /// JobFunded (the job's customer = From), JobClaimed (operator = From), AdvanceRequested (the
  /// job's operator = From) or AdvanceReleased (the job's customer = From). Each of those
  /// functions reads the Agent ID registry for that party in the same transaction and reverts
  /// without an Agent ID, so holder status is established at that block. There is no
  /// current-time registry lookup and no cache in the count: an ID that lapses later still
  /// counted when it acted. A call through another contract (a Safe, a smart wallet, a relayer)
  /// has that contract as To and never counts; neither do calls that check no Agent ID (accept,
  /// decline, withdrawAsk, refund including the idle-claim refund, dispute, cancel, admin calls):
  /// AdvanceWithdrawn and JobRefunded are not in the list above.
  async function gate() {
    const direct = `SELECT tx_hash, sender, block, ts FROM txs WHERE to_addr = ? AND status = 1 AND ts >= ? AND ts <= ?`;
    const rows = db.all(
      `WITH direct AS (${direct}),
       qualifying AS (
         SELECT d.sender, d.tx_hash, d.block, d.ts, e.log_index, e.name,
                CASE e.name
                  WHEN 'JobCreated' THEN j.operator_id
                  WHEN 'JobPosted' THEN json_extract(e.args, '$.customerId')
                  WHEN 'JobFunded' THEN j.customer_id
                  WHEN 'JobClaimed' THEN json_extract(e.args, '$.operatorId')
                  WHEN 'AdvanceRequested' THEN json_extract(e.args, '$.operatorId')
                  WHEN 'AdvanceReleased' THEN json_extract(e.args, '$.customerId')
                END AS agent_id
         FROM direct d
         JOIN events e ON e.tx_hash = d.tx_hash AND e.contract = 'JobVault'
         LEFT JOIN jobs j ON j.job_id = e.job_id
         WHERE (e.name = 'JobCreated' AND lower(json_extract(e.args, '$.operator')) = d.sender)
            OR (e.name = 'JobPosted' AND lower(json_extract(e.args, '$.customer')) = d.sender)
            OR (e.name = 'JobFunded' AND j.customer = d.sender)
            OR (e.name = 'JobClaimed' AND lower(json_extract(e.args, '$.operator')) = d.sender)
            OR (e.name = 'AdvanceRequested' AND j.operator = d.sender)
            OR (e.name = 'AdvanceReleased' AND j.customer = d.sender)
       ),
       ranked AS (
         SELECT q.*, ROW_NUMBER() OVER (PARTITION BY sender ORDER BY block, log_index) AS k FROM qualifying q
       )
       SELECT r.sender, r.tx_hash AS first_tx, r.block AS first_block, r.ts AS first_ts, r.log_index, r.name AS first_event, r.agent_id,
              (SELECT COUNT(*) FROM direct d2 WHERE d2.sender = r.sender) AS n
       FROM ranked r WHERE r.k = 1 ORDER BY r.block, r.log_index`,
      vault, cfg.windowStart, cfg.windowEnd,
    );
    const counted = new Set(rows.map((r) => r.sender));
    const directSenders = db.all(`SELECT DISTINCT sender FROM (${direct})`, vault, cfg.windowStart, cfg.windowEnd).map((r) => r.sender);
    const indirect = db.get(
      'SELECT COUNT(*) AS n FROM txs WHERE status = 1 AND (to_addr IS NULL OR to_addr != ?) AND ts >= ? AND ts <= ?',
      vault, cfg.windowStart, cfg.windowEnd,
    ).n;
    // Handles are shown next to the counted addresses for reading only; the count never uses them.
    const named = await mapLimit(rows, 8, async (r) => ({ ...r, handle: (await holder(r.sender)).handle }));
    // Team wallets (TEAM_ADDRESSES) are flagged, never dropped: the count is the same either way.
    const team = new Map(cfg.teamAddresses.map((a) => [lower(a), 'team member']));
    const byDay = new Map();
    rows.forEach((r, i) => byDay.set(new Date(r.first_ts * 1000).toISOString().slice(0, 10), i + 1));
    return {
      chainId: cfg.chainId,
      count: rows.length,
      target: cfg.gateTarget,
      reached: rows.length >= cfg.gateTarget,
      window: { start: iso(cfg.windowStart), end: iso(cfg.windowEnd) },
      contracts: [cfg.jobVault],
      contractLinks: [{ name: 'JobVault', address: cfg.jobVault, url: explorerAddr(cfg.jobVault) }],
      cumulativeByDay: [...byDay.entries()].map(([date, count]) => ({ date, count })),
      holders: named.map((r) => ({
        address: getAddress(r.sender),
        agentId: r.handle ? `${r.handle}.ai` : null, // the handle now, for reading only
        agentIdHash: idHash(r.agent_id), // the Agent ID JobVault checked in the first transaction
        qualifiedBy: r.first_event,
        firstInteraction: iso(r.first_ts),
        transactions: r.n,
        url: explorerAddr(getAddress(r.sender)),
        team: team.get(r.sender) ?? null,
        firstTx: r.first_tx,
        firstTxUrl: explorerTx(r.first_tx),
        firstBlock: r.first_block,
        firstTxContract: 'JobVault',
      })),
      outsideTeam: rows.filter((r) => !team.has(r.sender)).length,
      sendersNotCounted: directSenders.filter((s) => !counted.has(s)).length,
      indirectCalls: indirect,
      method:
        'Counted: each distinct wallet that signed and sent (the From of the outer transaction) a successful transaction whose To is JobVault itself, ' +
        'mined inside the window, that emitted JobCreated or JobClaimed with that wallet as operator, JobPosted or JobFunded with that wallet as the ' +
        "job's customer, AdvanceRequested with that wallet as the job's operator, or AdvanceReleased with that wallet as the job's customer. Each of " +
        'those calls checks the Agent ID registry for that wallet in the same transaction and reverts without an Agent ID, so the contract proved the ' +
        'wallet held an Agent ID at that block. Nothing is looked up now and nothing is cached: an ID that lapses later still counts. Each wallet counts ' +
        'once, by its first such transaction. Not counted: calls that check no Agent ID (accept, finalize, decline, withdraw an ask, dispute, refund, ' +
        'cancel, admin calls), calls that reach JobVault through a Safe, a relayer, a smart-contract wallet or any other contract (the To is then that contract), and ' +
        'reverted transactions. The handle shown next to an address is read now, for display only.',
      ...indexer.state(),
    };
  }

  // ── headline numbers ──

  async function stats() {
    const { now } = await clock();
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const r of db.all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status')) byStatus[r.status] = r.n;
    const byAdvanceStatus = Object.fromEntries(ADVANCE_STATUSES.map((s) => [s, 0]));
    for (const r of db.all('SELECT * FROM jobs')) byAdvanceStatus[rowAdvanceStatus(r, now)] += 1;
    const byRefundReason = Object.fromEntries(REFUND_REASONS.map((s) => [s, 0]));
    for (const r of db.all("SELECT refund_reason AS reason, COUNT(*) AS n FROM jobs WHERE status = 'Refunded' GROUP BY refund_reason")) {
      if (r.reason in byRefundReason) byRefundReason[r.reason] = r.n;
    }
    const sum = (name, field) =>
      db.all('SELECT args FROM events WHERE name = ?', name).reduce((acc, e) => acc + BigInt(JSON.parse(e.args)[field]), 0n);
    const n = (sql, ...p) => db.get(sql, ...p).n;
    const settledVolume = db.all("SELECT price FROM jobs WHERE status = 'Accepted'").reduce((acc, r) => acc + BigInt(r.price), 0n);
    const outstandingNow = db
      .all("SELECT advance_released FROM jobs WHERE status IN ('Funded', 'InProgress', 'Delivered')")
      .reduce((acc, r) => acc + BigInt(r.advance_released), 0n);
    const [g, live] = await Promise.all([
      gate(),
      cache('stats-live', () => Promise.all(['paused', 'totalEscrowed', 'totalOutstanding', 'totalWrittenOff'].map((f) => readVault(f)))),
    ]);
    const [paused, escrowed, outstanding, writtenOff] = live;
    return {
      jobs: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), byStatus, byAdvanceStatus, byRefundReason },
      holdersInteracted: g.count,
      gate: { count: g.count, target: g.target, reached: g.reached },
      advances: {
        jobsWithAsk: n('SELECT COUNT(*) AS n FROM jobs WHERE advance_asks > 0'),
        asks: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceRequested'"),
        declines: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceDeclined'"),
        declinesWithSuggestion: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceDeclined' AND json_extract(args, '$.suggested') != '0'"),
        withdrawals: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceWithdrawn'"),
        releases: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceReleased'"),
        releasesInFull: n(
          `SELECT COUNT(*) AS n FROM advance_moves r JOIN advance_moves a
             ON a.job_id = r.job_id AND a.kind = 'ask' AND a.ask_no = r.ask_no
           WHERE r.kind = 'release' AND a.amount = r.amount`,
        ),
        settled: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceSettled'"),
        writtenOff: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceWrittenOff'"),
        penalties: n("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceWrittenOff' AND json_extract(args, '$.penalty') = 1"),
        released: money(sum('AdvanceReleased', 'amount')),
        releasedThenSettled: money(sum('AdvanceSettled', 'amount')),
        principalWrittenOff: money(sum('CustomerSideWriteOffRecorded', 'principal')),
        outstanding: money(outstandingNow),
      },
      settledVolume: money(settledVolume),
      vault: {
        escrowed: money(escrowed),
        outstanding: money(outstanding),
        lifetimeWrittenOff: money(writtenOff),
        acceptingJobs: !paused,
      },
      ...indexer.state(),
    };
  }

  // ── the cap a new job would allow ──

  /// "3", "3.5" or "3.25" USDT, as wei.
  function amountParam(value, name) {
    if (typeof value !== 'string' || !/^\d{1,6}(\.\d{1,18})?$/.test(value.trim())) {
      throw new HttpError(400, 'bad_amount', `Give the ${name} in USDT, like 3 or 3.50.`);
    }
    return parseUnits(value.trim(), 18);
  }

  /// The most a customer could release early on a job this operator has not made yet:
  /// min(price × the operator's rate, its headroom, the job's budget), on live state.
  /// `limitedBy` names the term that sets it; `blocked` says why no ask would be possible. It is
  /// an estimate: the cap is checked again when the operator asks and when the customer
  /// releases, and the customer decides whether to release anything at all.
  async function quote({ operator, customer, price, budget } = {}) {
    if (typeof operator !== 'string' || !isAddress(operator)) throw new HttpError(400, 'bad_address', 'Give the operator as a 0x address.');
    if (customer && !isAddress(customer)) throw new HttpError(400, 'bad_address', 'Give the customer as a 0x address.');
    const p = amountParam(price, 'price');
    const b = budget ? amountParam(budget, 'budget') : p;
    if (b > p) throw new HttpError(400, 'over_budget', 'The operating budget cannot be more than the price.');
    const op = getAddress(operator);
    const cust = customer ? getAddress(customer) : null;

    const [c, k, live, opParty, custCredit] = await Promise.all([
      cache(`credit:${op}`, () => readVault('creditOf', [op])),
      constants(),
      pauseAndCap(),
      party(op),
      cust ? cache(`credit:${cust}`, () => readVault('creditOf', [cust])) : null,
    ]);
    const [paused, maxJob] = live;

    const byRate = (p * BigInt(c.rateBps)) / 10_000n;
    const terms = { byRate, headroom: c.headroom, budget: b };
    let cap = byRate;
    if (c.headroom < cap) cap = c.headroom;
    if (b < cap) cap = b;
    const bound = limitedBy({ cap, ...terms });

    const usd = (w) => money(w).usdt;
    let blocked = null;
    const block = (code, message) => {
      blocked ??= { code, message };
    };
    if (c.agentId === 0n) block('no_agent_id', 'This address holds no Agent ID, so it cannot make jobs or ask for an early release.');
    if (custCredit) {
      if (custCredit.agentId === 0n) block('customer_no_agent_id', 'The customer holds no Agent ID, so JobVault will not take the job.');
      else if (custCredit.agentId === c.agentId) block('same_agent_id', 'The operator and the customer are the same Agent ID.');
    }
    if (paused) block('paused', 'JobVault is paused, so no job, ask or release can be made.');
    if (p < k.MIN_JOB_PAYMENT || p > maxJob) block('price_out_of_range', `JobVault takes jobs from ${usd(k.MIN_JOB_PAYMENT)} to ${usd(maxJob)} USDT.`);
    if (cap < k.MIN_ADVANCE) {
      block(
        bound === 'headroom' ? 'no_headroom' : 'too_small',
        bound === 'headroom'
          ? `The operator's limit is in use: ${usd(c.headroom)} USDT left, under the ${usd(k.MIN_ADVANCE)} USDT smallest ask. Settled jobs free what they released; write-offs never come back.`
          : `That comes to under ${usd(k.MIN_ADVANCE)} USDT, the smallest ask.`,
      );
    }

    return {
      operator: opParty,
      customer: cust ? await party(cust) : null,
      price: money(p),
      budget: money(b),
      rateBps: Number(c.rateBps),
      steps: { rate: money(byRate), headroom: money(c.headroom), budget: money(b) },
      limitedBy: bound,
      cap: money(cap),
      blocked,
      // If the customer released the whole cap: what the operator would get at settlement, and
      // what each side would end with if the operator walked away.
      ifReleasedInFull: { releasedEarly: money(cap), atSettlement: money(p - cap) },
      ifWalkAway: { customerRecovers: money(p - cap), keptByOperator: money(cap) },
      ...indexer.state(),
    };
  }

  return { stats, listJobs, jobDetail, featuredSettlement, reports, credit, rules, gate, holder, quote, releasableNow };
}
