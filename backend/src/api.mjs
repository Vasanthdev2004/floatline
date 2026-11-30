// Read-only API for the website. Everything comes from the event index plus a few live
// contract reads, cached briefly. Nothing here takes a name: lookups are by address or job ID,
// and a .ai handle is only ever shown next to an address that is already on-chain in Floatline.

import { parseEventLogs, parseUnits, getAddress, isAddress, isHex, toHex } from 'viem';
import { VAULT_ABI, POOL_ABI, ERC20_ABI, REGISTRY_ABI } from './abi.mjs';
import { lower, money, iso, ttlCache, mapLimit } from './chain.mjs';
import { HttpError } from './merchant.mjs';

const STATUSES = ['Created', 'Funded', 'InProgress', 'Delivered', 'Accepted', 'Refunded', 'Cancelled', 'Posted'];
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const HOLDER_TTL_S = 600;
const STARTING_RATE_BPS = 5000; // FloatPool.BASE_BPS

export function createApi({ cfg, db, client, indexer, documents }) {
  const cache = ttlCache(cfg.cacheMs);
  const receipts = new Map();
  const vault = lower(cfg.jobVault);
  const pool = lower(cfg.floatPool);
  const explorerTx = (h) => (cfg.explorer && h ? `${cfg.explorer}/tx/${h}` : null);
  const explorerAddr = (a) => (cfg.explorer && a ? `${cfg.explorer}/address/${a}` : null);
  const readVault = (functionName, args = []) => client.readContract({ address: cfg.jobVault, abi: VAULT_ABI, functionName, args });
  const readPool = (functionName, args = []) => client.readContract({ address: cfg.floatPool, abi: POOL_ABI, functionName, args });

  // ── Agent ID lookups, address -> handle, cached ──

  /// `unknown` means the registry could not be read and nothing was read before: the address is
  /// neither a holder nor a non-holder. Nothing is stored for it, so the next call asks again.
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

  function jobBase(r) {
    const principal = r.advance_principal ? BigInt(r.advance_principal) : null;
    const fee = r.advance_fee ? BigInt(r.advance_fee) : null;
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
      advance:
        r.advance_status === 'None'
          ? { status: 'None' }
          : { status: r.advance_status, principal: money(principal), fee: money(fee), rateBps: r.advance_rate_bps },
      settlement:
        r.status === 'Accepted'
          ? {
              poolRepaid: money(r.advance_repaid ?? '0'),
              operatorNet: money(r.operator_net ?? r.price),
              acceptedByCustomer: r.explicit_acceptance === 1,
              creditEarned: r.credited === 1,
            }
          : null,
    };
  }

  async function jobView(r) {
    const unclaimed = r.operator === ZERO_ADDRESS;
    const [customer, operator] = await Promise.all([party(r.customer), unclaimed ? null : party(r.operator)]);
    // The brief's title, when the terms file is published: lists read better with it.
    const view = { ...jobBase(r), customer, operator, title: documents ? documents.titleOf(r.terms_hash) : null };
    if (r.status !== 'Posted') return view;
    // What an operator needs before claiming: can it still be claimed, and can it draw an advance.
    const eligible = r.customer_id
      ? await cache(`eligible:${r.customer_id}`, () => readPool('advanceEligibleCustomer', [BigInt(r.customer_id)])).catch(() => null)
      : null;
    // An open job's brief travels with it, so the board can show what is asked without a second read.
    const brief = documents ? documents.forJob(r).brief : null;
    return { ...view, claimable: r.deadline > Math.floor(Date.now() / 1000), advanceEligibleCustomer: eligible, brief };
  }

  async function listJobs({ status, party: who, limit = 50, offset = 0 } = {}) {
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
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const off = Math.max(0, Number(offset) || 0);
    const total = db.get(`SELECT COUNT(*) AS n FROM jobs ${clause}`, ...params).n;
    const rows = db.all(`SELECT * FROM jobs ${clause} ORDER BY created_block DESC, job_id LIMIT ? OFFSET ?`, ...params, lim, off);
    return { total, limit: lim, offset: off, jobs: await mapLimit(rows, 8, jobView), ...indexer.state() };
  }

  /// The USDT transfers inside one transaction, in log order, with Floatline's own addresses
  /// named. This is the settlement receipt: pool first, then the operator.
  async function transfersIn(txHash, names) {
    if (!receipts.has(txHash)) {
      const r = await client.getTransactionReceipt({ hash: txHash });
      const list = parseEventLogs({
        abi: ERC20_ABI,
        logs: r.logs.filter((l) => lower(l.address) === lower(cfg.usdt)),
        eventName: 'Transfer',
        strict: false,
      }).map((e) => ({ logIndex: Number(e.logIndex), from: lower(e.args.from), to: lower(e.args.to), value: e.args.value.toString() }));
      receipts.set(txHash, list);
      if (receipts.size > 2000) receipts.delete(receipts.keys().next().value);
    }
    const label = (a) => names[a] ?? null;
    return receipts.get(txHash).map((t, i) => ({
      order: i + 1,
      logIndex: t.logIndex,
      from: getAddress(t.from),
      fromLabel: label(t.from),
      to: getAddress(t.to),
      toLabel: label(t.to),
      amount: money(t.value),
    }));
  }

  function settlementCreditChange(row, events) {
    if (row.credited !== 1 || !row.operator_id) return null;
    const recorded = events.find((e) => e.name === 'CreditRepaymentRecorded' && e.tx_hash === row.ended_tx);
    if (!recorded) return null;
    // FloatPool emits RateChanged immediately after this job's credited repayment. Use that
    // exact log, even when a transaction settles multiple jobs or the operator changed wallets.
    const after = db.get(
      `SELECT json_extract(args, '$.newRateBps') AS rate FROM events
       WHERE block = ? AND log_index = ? AND tx_hash = ? AND name = 'RateChanged'
         AND json_extract(args, '$.agentId') = ?`,
      recorded.block, recorded.log_index + 1, recorded.tx_hash, row.operator_id,
    );
    if (!after) return null;
    // Other jobs can settle after the advance was drawn, so the draw's rate is not the prior rate.
    const before = db.get(
      `SELECT json_extract(args, '$.newRateBps') AS rate FROM events
       WHERE name = 'RateChanged' AND json_extract(args, '$.agentId') = ?
         AND (block, log_index) < (?, ?)
       ORDER BY block DESC, log_index DESC LIMIT 1`,
      row.operator_id, recorded.block, recorded.log_index,
    );
    return { beforeBps: before ? Number(before.rate) : STARTING_RATE_BPS, afterBps: Number(after.rate) };
  }

  async function jobDetail(jobId) {
    if (typeof jobId !== 'string' || !isHex(jobId) || jobId.length !== 66) throw new HttpError(400, 'bad_job_id', 'A job ID is 0x + 64 hex characters.');
    const r = db.get('SELECT * FROM jobs WHERE job_id = ?', jobId.toLowerCase());
    if (!r) throw new HttpError(404, 'unknown_job', 'No job with that ID has been indexed.', indexer.state());
    const view = await jobView(r);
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

    let receipt = null;
    if (r.ended_tx && (r.status === 'Accepted' || r.status === 'Refunded')) {
      const names = { [vault]: 'JobVault', [pool]: 'FloatPool', [r.operator]: 'Operator', [r.customer]: 'Customer' };
      const transfers = await transfersIn(r.ended_tx, names);
      receipt = {
        kind: r.status === 'Accepted' ? 'settlement' : 'refund',
        tx: r.ended_tx,
        txUrl: explorerTx(r.ended_tx),
        at: iso(r.ended_ts),
        transfers,
        poolPaidFirst:
          r.status === 'Accepted' && r.advance_status === 'Repaid'
            ? transfers.length >= 2 && transfers[0].toLabel === 'FloatPool' && transfers[1].toLabel === 'Operator'
            : null,
      };
    }
    return {
      ...view,
      operatorAgentIdHash: r.operator_id ? toHex(BigInt(r.operator_id), { size: 32 }) : null,
      customerAgentIdHash: r.customer_id ? toHex(BigInt(r.customer_id), { size: 32 }) : null,
      timeline,
      receipt,
      creditChange: settlementCreditChange(r, events),
      documents: documents ? documents.forJob(r) : { terms: null, delivery: null, brief: null },
      ...indexer.state(),
    };
  }

  /// Field reports: delivered work whose file is published, newest first. Settled ones carry
  /// how the money moved and whether the analyst's credit moved with it; refunded ones stay
  /// listed, so a disputed answer is shown rather than hidden.
  async function reports({ limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = db.all(
      `SELECT j.* FROM jobs j JOIN documents d ON d.hash = j.delivery_hash
       WHERE j.status IN ('Delivered', 'Accepted', 'Refunded') ORDER BY j.delivered_ts DESC, j.job_id LIMIT ?`,
      lim,
    );
    const out = await mapLimit(rows, 8, async (r) => {
      const events = r.status === 'Accepted' ? db.all('SELECT * FROM events WHERE job_id = ? ORDER BY block, log_index', r.job_id) : [];
      return {
        ...(await jobView(r)),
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

  async function featuredSettlement() {
    const row = db.get(
      `SELECT j.job_id FROM events e JOIN jobs j ON j.job_id = e.job_id
       WHERE e.name = 'JobSettled' AND j.status = 'Accepted'
       ORDER BY COALESCE(j.credited, 0) DESC, (j.advance_status = 'Repaid') DESC,
                e.block DESC, e.log_index DESC LIMIT 1`,
    );
    return { job: row ? await jobDetail(row.job_id) : null, ...indexer.state() };
  }

  // ── credit ──

  async function credit(address) {
    if (typeof address !== 'string' || !isAddress(address)) throw new HttpError(400, 'bad_address', 'Credit is looked up by 0x address only.');
    const account = getAddress(address);
    const [c, h] = await Promise.all([cache(`credit:${account}`, () => readPool('creditOf', [account])), holder(account)]);
    const jobsAsOperator = db.all('SELECT * FROM jobs WHERE operator = ? ORDER BY created_block DESC LIMIT 100', lower(account));
    const jobsAsCustomer = db.all('SELECT * FROM jobs WHERE customer = ? ORDER BY created_block DESC LIMIT 100', lower(account));
    const base = {
      address: account,
      url: explorerAddr(account),
      jobsAsOperator: await mapLimit(jobsAsOperator, 8, jobView),
      jobsAsCustomer: await mapLimit(jobsAsCustomer, 8, jobView),
      ...indexer.state(),
    };
    if (c.agentId === 0n) {
      return { ...base, hasAgentId: false, agentId: null, note: 'This address holds no Agent ID, so it cannot create jobs or borrow.' };
    }

    const id = c.agentId.toString();
    const [repaid, eligible, customerSideWriteOffs] = await cache(`credit-extra:${id}`, () =>
      Promise.all([readPool('repaidJobs', [c.agentId]), readPool('advanceEligibleCustomer', [c.agentId]), readPool('customerSideWriteOffJobs', [c.agentId])]),
    );

    // Rate history: the starting rate, then every RateChanged for this Agent ID.
    const changes = db
      .all("SELECT * FROM events WHERE name = 'RateChanged' ORDER BY block, log_index")
      .filter((e) => JSON.parse(e.args).agentId === id);
    const history = [{ rateBps: STARTING_RATE_BPS, at: null, reason: 'starting rate', tx: null, txUrl: null, jobId: null }];
    for (const e of changes) {
      const cause = db.get(
        "SELECT name, job_id FROM events WHERE tx_hash = ? AND name IN ('AdvanceWrittenOff', 'CreditRepaymentRecorded') ORDER BY log_index LIMIT 1",
        e.tx_hash,
      );
      const rateBps = Number(JSON.parse(e.args).newRateBps);
      // The real change: a write-off at or near the 30% floor moves the rate by less than 15.
      const points = (rateBps - history[history.length - 1].rateBps) / 100;
      const change = `${points > 0 ? '+' : points < 0 ? '−' : ''}${Math.abs(points)} ${Math.abs(points) === 1 ? 'point' : 'points'}`;
      history.push({
        rateBps,
        changePoints: points,
        at: iso(e.ts),
        reason: cause?.name === 'AdvanceWrittenOff' ? `write-off (${change})` : `credited repayment (${change})`,
        tx: e.tx_hash,
        txUrl: explorerTx(e.tx_hash),
        jobId: cause?.job_id ?? null,
      });
    }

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
      repayments: Number(repaid),
      writeOffs: Number(c.writeOffs),
      writeOffsAsCustomer: Number(customerSideWriteOffs),
      advanceEligibleAsCustomer: eligible,
      rateHistory: history,
    };
  }

  // ── pool and permissions ──

  /// The per-Agent-ID credit rules. They are constants in the FloatPool bytecode, so one read serves
  /// the whole process; a failed read is not kept, and the next request asks again.
  let rulesOnce = null;
  function poolRules() {
    const names = [
      'STARTER_LIMIT', 'LIMIT_STEP', 'MAX_ID_LIMIT', 'MIN_ADVANCE', 'MIN_CREDIT_PRINCIPAL', 'PAIR_CREDIT_CAP',
      'BASE_BPS', 'GROWTH_BPS', 'PENALTY_BPS', 'FLOOR_BPS', 'CAP_BPS', 'FEE_BPS',
    ];
    rulesOnce ??= Promise.all(names.map((name) => readPool(name)))
      .then(([starter, step, maxLimit, minAdvance, minCredit, pairCap, base, growth, penalty, floor, cap, fee]) => ({
        starterLimit: money(starter),
        limitStep: money(step),
        maxLimit: money(maxLimit),
        minAdvance: money(minAdvance),
        minCreditPrincipal: money(minCredit),
        pairCreditCap: Number(pairCap),
        startingRateBps: Number(base),
        stepBps: Number(growth),
        penaltyBps: Number(penalty),
        floorBps: Number(floor),
        capBps: Number(cap),
        feeBps: Number(fee),
      }))
      .catch((err) => {
        rulesOnce = null;
        throw err;
      });
    return rulesOnce;
  }

  async function poolInfo() {
    const live = await cache('pool', async () => {
      const [
        pPaused, maxExposure, maxAdvance, pendingExposure, pendingAdvance, raiseAt, assets, outstanding, writtenOff, reserve,
        pAdmin, pPending, pAcceptAt, hardExposure, hardAdvance, perId,
        vPaused, maxJob, minJob, hardJob, escrowed, vAdmin, vPending, vAcceptAt, review,
      ] = await Promise.all([
        readPool('paused'), readPool('maxTotalExposure'), readPool('maxAdvance'), readPool('pendingMaxTotalExposure'), readPool('pendingMaxAdvance'),
        readPool('capRaiseExecutableAt'), readPool('totalAssets'), readPool('totalOutstanding'), readPool('totalWrittenOff'), readPool('reserve'),
        readPool('admin'), readPool('pendingAdmin'), readPool('adminTransferAcceptableAt'), readPool('HARD_MAX_TOTAL_EXPOSURE'), readPool('HARD_MAX_ADVANCE'),
        poolRules(),
        readVault('paused'), readVault('maxJobPayment'), readVault('MIN_JOB_PAYMENT'), readVault('MAX_JOB_PAYMENT'), readVault('totalEscrowed'),
        readVault('admin'), readVault('pendingAdmin'), readVault('adminTransferAcceptableAt'), readVault('REVIEW_PERIOD'),
      ]);
      const none = (a) => (a === '0x0000000000000000000000000000000000000000' ? null : a);
      return {
        floatPool: {
          address: cfg.floatPool,
          url: explorerAddr(cfg.floatPool),
          paused: pPaused,
          admin: pAdmin,
          pendingAdmin: none(pPending),
          pendingAdminAcceptableAt: iso(pAcceptAt),
          capital: money(assets),
          idle: money(assets - outstanding),
          outstanding: money(outstanding),
          lifetimeWrittenOff: money(writtenOff),
          reserve: money(reserve),
          caps: { maxTotalExposure: money(maxExposure), maxAdvance: money(maxAdvance) },
          queuedCapRaise: raiseAt === 0n ? null : { maxTotalExposure: money(pendingExposure), maxAdvance: money(pendingAdvance), executableAt: iso(raiseAt) },
          hardCeilings: { maxTotalExposure: money(hardExposure), maxAdvance: money(hardAdvance) },
          exposureUsed: money(outstanding + writtenOff),
          perId,
        },
        jobVault: {
          address: cfg.jobVault,
          url: explorerAddr(cfg.jobVault),
          paused: vPaused,
          admin: vAdmin,
          pendingAdmin: none(vPending),
          pendingAdminAcceptableAt: iso(vAcceptAt),
          escrowed: money(escrowed),
          jobPrice: { min: money(minJob), max: money(maxJob), hardCeiling: money(hardJob) },
          reviewPeriodSeconds: Number(review),
        },
      };
    });

    // Advance-eligible customers, folded from the grant and revoke events.
    const eligible = new Map();
    for (const e of db.all("SELECT * FROM events WHERE name = 'AdvanceEligibleCustomerSet' ORDER BY block, log_index")) {
      const a = JSON.parse(e.args);
      const prior = eligible.get(a.customerId);
      eligible.set(a.customerId, { account: a.eligible ? lower(a.account) : prior?.account ?? null, eligible: a.eligible, since: e.ts, tx: e.tx_hash });
    }
    const customers = await mapLimit(
      [...eligible.entries()].filter(([, v]) => v.eligible && v.account),
      8,
      async ([, v]) => ({ ...(await party(v.account)), since: iso(v.since), tx: v.tx, txUrl: explorerTx(v.tx) }),
    );

    return {
      ...live,
      safe: { address: live.floatPool.admin, url: explorerAddr(live.floatPool.admin), sameAdminOnBoth: lower(live.floatPool.admin) === lower(live.jobVault.admin) },
      advanceEligibleCustomers: customers,
      token: { symbol: 'USDT', address: cfg.usdt, decimals: 18 },
      registry: cfg.registry,
      ...indexer.state(),
    };
  }

  // ── the 30-holder gate ──

  /// Distinct Agent ID holders that sent at least one successful transaction directly to
  /// JobVault or FloatPool inside the submission window. A transaction only appears in the
  /// index if it emitted a Floatline event; every state-changing function emits one and a
  /// reverted transaction emits none, so every row is a successful call. `sender` is the
  /// receipt's `from` (the wallet that signed the outer transaction) and `to_addr` its `to`, so a
  /// call routed through another contract (the Safe, a relayer, a smart-contract wallet) has
  /// that contract as `to_addr` and is not counted. Holder status is read now, not as of the call.
  ///
  /// Each holder carries its first qualifying transaction, so the count can be checked on the
  /// explorer without this server: that transaction's From is the wallet and its To one of the two.
  async function gate() {
    // Chain order, not just the timestamp: two calls in one block are ordered by their first log.
    const rows = db.all(
      `WITH calls AS (
         SELECT t.sender, t.tx_hash, t.to_addr, t.block, t.ts,
                (SELECT MIN(e.log_index) FROM events e WHERE e.tx_hash = t.tx_hash) AS log_index
         FROM txs t
         WHERE t.to_addr IN (?, ?) AND t.ts >= ? AND t.ts <= ?
       ), ranked AS (
         SELECT calls.*, ROW_NUMBER() OVER (PARTITION BY sender ORDER BY block, log_index) AS k, COUNT(*) OVER (PARTITION BY sender) AS n
         FROM calls
       )
       SELECT sender, tx_hash AS first_tx, to_addr AS first_to, block AS first_block, ts AS first_ts, n
       FROM ranked WHERE k = 1 ORDER BY first_block, log_index`,
      vault, pool, cfg.windowStart, cfg.windowEnd,
    );
    const checked = await mapLimit(rows, 8, async (r) => ({ ...r, ...(await holder(r.sender)) }));
    const holders = checked.filter((r) => r.isHolder);
    // A failed lookup with nothing read before proves nothing either way: it is reported on its
    // own, never as a sender without an Agent ID, and holder() asks the registry again next time.
    const unavailable = checked.filter((r) => r.unknown).length;
    // Who is on the team, from the chain where it can say so: depositors the Safe allowed and
    // customers it approved for advances (the team supplies them during the pilot). Wallets named
    // in TEAM_ADDRESSES are added. Flagged, never dropped: the count is the same either way.
    const team = new Map(cfg.teamAddresses.map((a) => [lower(a), 'team member']));
    const fold = (name, key, label) => {
      const on = new Map();
      for (const e of db.all('SELECT args FROM events WHERE name = ? ORDER BY block, log_index', name)) {
        const a = JSON.parse(e.args);
        on.set(lower(a[key]), a.allowed ?? a.eligible);
      }
      for (const [addr, yes] of on) if (yes && !team.has(addr)) team.set(addr, label);
    };
    fold('DepositorAllowed', 'depositor', 'pool depositor');
    fold('AdvanceEligibleCustomerSet', 'account', 'approved customer');
    const byDay = new Map();
    holders.forEach((r, i) => byDay.set(new Date(r.first_ts * 1000).toISOString().slice(0, 10), i + 1));
    return {
      chainId: cfg.chainId,
      count: holders.length,
      target: cfg.gateTarget,
      reached: holders.length >= cfg.gateTarget,
      window: { start: iso(cfg.windowStart), end: iso(cfg.windowEnd) },
      contracts: [cfg.jobVault, cfg.floatPool],
      contractLinks: [
        { name: 'JobVault', address: cfg.jobVault, url: explorerAddr(cfg.jobVault) },
        { name: 'FloatPool', address: cfg.floatPool, url: explorerAddr(cfg.floatPool) },
      ],
      cumulativeByDay: [...byDay.entries()].map(([date, count]) => ({ date, count })),
      holders: holders.map((r) => ({
        address: getAddress(r.sender),
        agentId: r.handle ? `${r.handle}.ai` : null,
        firstInteraction: iso(r.first_ts),
        transactions: r.n,
        url: explorerAddr(getAddress(r.sender)),
        team: team.get(lower(r.sender)) ?? null,
        firstTx: r.first_tx,
        firstTxUrl: explorerTx(r.first_tx),
        firstBlock: r.first_block,
        firstTxContract: r.first_to === vault ? 'JobVault' : 'FloatPool',
        agentIdCheckedAt: iso(r.checkedAt),
      })),
      outsideTeam: holders.filter((r) => !team.has(lower(r.sender))).length,
      sendersWithoutAgentId: checked.filter((r) => !r.isHolder && !r.unknown).length,
      holderLookupUnavailable: unavailable,
      method:
        'Counted: each distinct wallet that signed and sent (the From of the outer transaction) at least one successful transaction ' +
        'whose To is JobVault or FloatPool itself, mined inside the window, and that holds an Agent ID when this count is read: ' +
        'registry balanceOf above zero and a handle, read at query time, not as of the call (cached up to 10 minutes, and the last ' +
        'answer is kept while the registry cannot be reached). Not counted: calls that reach the contracts through a Safe, a relayer, ' +
        'a smart-contract wallet or any other contract, since the To is then that contract; reverted transactions; and senders the ' +
        'registry has never answered for, which are reported apart and checked again on the next count.',
      ...indexer.state(),
    };
  }

  // ── headline numbers ──

  async function stats() {
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
    for (const r of db.all('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status')) byStatus[r.status] = r.n;
    const sum = (name, field) =>
      db.all('SELECT args FROM events WHERE name = ?', name).reduce((acc, e) => acc + BigInt(JSON.parse(e.args)[field]), 0n);
    const settledVolume = db.all("SELECT price FROM jobs WHERE status = 'Accepted'").reduce((acc, r) => acc + BigInt(r.price), 0n);
    const [g, p] = await Promise.all([gate(), poolInfo()]);
    return {
      jobs: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), byStatus },
      holdersInteracted: g.count,
      gate: { count: g.count, target: g.target, reached: g.reached },
      advances: {
        issued: db.get("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceIssued'").n,
        repaid: db.get("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceRepaid'").n,
        writtenOff: db.get("SELECT COUNT(*) AS n FROM events WHERE name = 'AdvanceWrittenOff'").n,
        principalIssued: money(sum('AdvanceIssued', 'principal')),
        principalRepaid: money(sum('AdvanceRepaid', 'principal')),
        feesPaid: money(sum('AdvanceRepaid', 'fee')),
        principalWrittenOff: money(sum('CustomerSideWriteOffRecorded', 'principal')),
      },
      settledVolume: money(settledVolume),
      pool: {
        capital: p.floatPool.capital,
        outstanding: p.floatPool.outstanding,
        lifetimeWrittenOff: p.floatPool.lifetimeWrittenOff,
        reserve: p.floatPool.reserve,
        lending: !p.floatPool.paused,
        acceptingJobs: !p.jobVault.paused,
      },
      ...indexer.state(),
    };
  }

  // ── the pool over time ──

  /// Every FloatPool event that moves money, oldest first, with the pool's running totals after it:
  /// what is out on advances, what has been written off for good, and the pool's capital as far as
  /// the events alone give it (deposits and withdrawals, fees kept, losses taken by the pool).
  function poolHistory() {
    const rows = db.all(
      "SELECT * FROM events WHERE name IN ('Deposited', 'Withdrawn', 'AdvanceIssued', 'AdvanceRepaid', 'AdvanceWrittenOff') ORDER BY block, log_index",
    );
    let capital = 0n;
    let outstanding = 0n;
    let writtenOff = 0n;
    const principalOf = new Map();
    const points = [];
    for (const r of rows) {
      const a = JSON.parse(r.args);
      let amount = 0n;
      if (r.name === 'Deposited') {
        amount = BigInt(a.assets);
        capital += amount;
      } else if (r.name === 'Withdrawn') {
        amount = BigInt(a.assets);
        capital -= amount;
      } else if (r.name === 'AdvanceIssued') {
        amount = BigInt(a.principal);
        principalOf.set(r.job_id, amount);
        outstanding += amount;
      } else if (r.name === 'AdvanceRepaid') {
        amount = BigInt(a.principal);
        outstanding -= amount;
        capital += BigInt(a.fee) - BigInt(a.toReserve);
      } else {
        amount = principalOf.get(r.job_id) ?? BigInt(a.bondSlashed) + BigInt(a.reserveUsed) + BigInt(a.socialized);
        outstanding -= amount;
        writtenOff += amount;
        capital -= BigInt(a.socialized);
      }
      points.push({
        at: iso(r.ts),
        block: r.block,
        event: r.name,
        jobId: r.job_id,
        tx: r.tx_hash,
        txUrl: explorerTx(r.tx_hash),
        amount: money(amount),
        capital: money(capital),
        outstanding: money(outstanding),
        writtenOff: money(writtenOff),
      });
    }
    return { points, ...indexer.state() };
  }

  // ── advance quote ──

  /// The FloatPool and JobVault constants a quote needs, read once like the credit rules.
  let quoteConstantsOnce = null;
  function quoteConstants() {
    quoteConstantsOnce ??= Promise.all([
      readPool('MIN_ADVANCE'), readPool('FEE_BPS'), readPool('HARD_MAX_TOTAL_EXPOSURE'), readPool('ID_EXPOSURE_CAP_BPS'),
      readPool('UTILIZATION_CAP_BPS'), readVault('MIN_JOB_PAYMENT'),
    ])
      .then(([minAdvance, feeBps, hardExposure, idCapBps, utilCapBps, minJob]) => ({
        minAdvance, feeBps: BigInt(feeBps), hardExposure, idCapBps: BigInt(idCapBps), utilCapBps: BigInt(utilCapBps), minJob,
      }))
      .catch((err) => {
        quoteConstantsOnce = null;
        throw err;
      });
    return quoteConstantsOnce;
  }

  /// "3", "3.5" or "3.25" USDT, as wei.
  function amountParam(value, name) {
    if (typeof value !== 'string' || !/^\d{1,6}(\.\d{1,18})?$/.test(value.trim())) {
      throw new HttpError(400, 'bad_amount', `Give the ${name} in USDT, like 3 or 3.50.`);
    }
    return parseUnits(value.trim(), 18);
  }

  /// What FloatPool would advance on a job the operator has not posted yet. It takes the same steps
  /// as FloatPool._quote on live state: the price times the operator's rate, then the lowest of that,
  /// the operator's headroom, the per-advance cap and the job's budget, then the pool-wide checks.
  /// `limitedBy` names the step that set the amount; `blocked` says why there would be no advance.
  /// It is an estimate: the real amount is fixed when the operator calls requestAdvance on the funded
  /// job, and state can change before then.
  async function quote({ operator, customer, price, budget } = {}) {
    if (typeof operator !== 'string' || !isAddress(operator)) throw new HttpError(400, 'bad_address', 'Give the operator as a 0x address.');
    if (customer && !isAddress(customer)) throw new HttpError(400, 'bad_address', 'Give the customer as a 0x address.');
    const p = amountParam(price, 'price');
    const b = budget ? amountParam(budget, 'budget') : p;
    if (b > p) throw new HttpError(400, 'over_budget', 'The operating budget cannot be more than the price.');
    const op = getAddress(operator);
    const cust = customer ? getAddress(customer) : null;

    const [c, k, live, opParty, custCredit] = await Promise.all([
      cache(`credit:${op}`, () => readPool('creditOf', [op])),
      quoteConstants(),
      cache('quote-live', () =>
        Promise.all([
          readPool('paused'), readPool('maxAdvance'), readPool('maxTotalExposure'), readPool('totalAssets'),
          readPool('totalOutstanding'), readPool('totalWrittenOff'), readVault('paused'), readVault('maxJobPayment'),
        ]),
      ),
      party(op),
      cust ? cache(`credit:${cust}`, () => readPool('creditOf', [cust])) : null,
    ]);
    const [poolPaused, maxAdvance, maxExposure, assets, outstanding, writtenOff, vaultPaused, maxJob] = live;

    const byRate = (p * BigInt(c.rateBps)) / 10_000n;
    const steps = [
      ['rate', byRate],
      ['headroom', c.headroom],
      ['maxAdvance', maxAdvance],
      ['budget', b],
    ];
    let [limitedBy, principal] = steps[0];
    for (const [rule, v] of steps) if (v < principal) [limitedBy, principal] = [rule, v];
    const fee = (principal * k.feeBps) / 10_000n;

    const usd = (w) => money(w).usdt;
    let blocked = null;
    const block = (code, message) => {
      blocked ??= { code, message };
    };
    if (c.agentId === 0n) block('no_agent_id', 'This address holds no Agent ID, so it cannot post jobs or draw advances.');
    if (custCredit) {
      if (custCredit.agentId === 0n) block('customer_no_agent_id', 'The customer holds no Agent ID, so JobVault will not take the job.');
      else if (custCredit.agentId === c.agentId) block('same_agent_id', 'The operator and the customer are the same Agent ID.');
      else if (!(await cache(`eligible:${custCredit.agentId}`, () => readPool('advanceEligibleCustomer', [custCredit.agentId])))) {
        block('customer_not_eligible', "This customer is not on the pool's advance-eligible list, so its jobs draw no advance.");
      }
    }
    if (poolPaused || vaultPaused) block('paused', 'The pool or JobVault is paused, so no advances are paid.');
    if (p < k.minJob || p > maxJob) block('price_out_of_range', `JobVault takes jobs from ${usd(k.minJob)} to ${usd(maxJob)} USDT.`);
    if (principal < k.minAdvance) {
      block(
        limitedBy === 'headroom' ? 'no_headroom' : 'too_small',
        limitedBy === 'headroom'
          ? `The operator's limit is in use: ${usd(c.headroom)} USDT left, under the ${usd(k.minAdvance)} USDT smallest advance. Repaid advances free it again.`
          : `That comes to under ${usd(k.minAdvance)} USDT, the smallest advance the pool pays.`,
      );
    }
    if (principal + fee > p) block('exceeds_escrow', 'The advance and its fee would be more than the price held in escrow.');
    if (principal > assets - outstanding) block('liquidity', 'The pool does not have that much idle capital right now.');
    const exposure = outstanding + writtenOff + principal;
    if (exposure > maxExposure || exposure > k.hardExposure) block('exposure_cap', "The pool's exposure cap would be passed.");
    if ((c.outstanding + principal) * 10_000n > k.idCapBps * assets) block('id_cap', 'One Agent ID can hold at most 10% of the pool in advances.');
    if ((outstanding + principal) * 10_000n > k.utilCapBps * assets) block('utilization_cap', 'Advances can use at most 80% of the pool.');

    const paid = blocked ? 0n : principal;
    const paidFee = blocked ? 0n : fee;
    return {
      operator: opParty,
      customer: cust ? await party(cust) : null,
      price: money(p),
      budget: money(b),
      rateBps: Number(c.rateBps),
      steps: Object.fromEntries(steps.map(([rule, v]) => [rule, money(v)])),
      limitedBy,
      blocked,
      principal: money(paid),
      fee: money(paidFee),
      atSettlement: { poolRepaid: money(paid + paidFee), operatorNet: money(p - paid - paidFee) },
      ...indexer.state(),
    };
  }

  return { stats, listJobs, jobDetail, featuredSettlement, reports, credit, poolInfo, poolHistory, gate, holder, quote };
}
