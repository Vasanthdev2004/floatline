// Event indexer: reads every JobVault log from the deployment block, stores it decoded, and
// folds it into the current state of each job and its negotiation (advance_moves).
//
// It is the only writer of the events, jobs, advance_moves and txs tables. It stays a few
// blocks behind the chain head so it never records a log that a reorg could remove.

import { parseEventLogs } from 'viem';
import { VAULT_ABI } from './abi.mjs';
import { lower, plainArgs, mapLimit, logsServedAt } from './chain.mjs';

// How far behind the head a range must be before its log history is checked.
const CANARY_DEPTH = 2000n;
// The operator of a posted job that nobody has claimed yet.
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_HASH = `0x${'0'.repeat(64)}`;

export class LogHistoryError extends Error {}

const ASKING = new Set(['Funded', 'InProgress']);
const ENDED = new Set(['Accepted', 'Refunded', 'Cancelled']);

/**
 * The display status of a job's early release (spec 19, A8). First match wins:
 * WrittenOff (released, job Refunded), Settled (released, job Accepted), Released (released),
 * NoRelease (job ended after at least one ask), Lapsed (an ask is open but can no longer be
 * released: the deadline passed, or the job left Funded/InProgress by delivery), Asked (an ask
 * is open), Declined (the last move was a decline), None.
 *
 * `now` is the chain's clock in seconds; without it the deadline is not considered.
 */
export function advanceStatus({ status, asks, openAsk, released, lastMove, deadline }, now = null) {
  if (BigInt(released ?? 0) > 0n) return status === 'Refunded' ? 'WrittenOff' : status === 'Accepted' ? 'Settled' : 'Released';
  if (ENDED.has(status) && asks > 0) return 'NoRelease';
  if (BigInt(openAsk ?? 0) > 0n) {
    const pastDeadline = now !== null && now >= Number(deadline);
    return pastDeadline || !ASKING.has(status) ? 'Lapsed' : 'Asked';
  }
  if (asks > 0 && lastMove === 'decline') return 'Declined';
  return 'None';
}

/** advanceStatus for a row of the jobs table. */
export function rowAdvanceStatus(r, now = null) {
  return advanceStatus(
    { status: r.status, asks: r.advance_asks, openAsk: r.advance_open_ask, released: r.advance_released, lastMove: r.advance_last_move, deadline: r.deadline },
    now,
  );
}

export function createIndexer({ cfg, db, client, logsClient = client, log = () => {} }) {
  let lastError = null;
  let running = null;
  const blockTs = new Map();

  const insertEvent = db.raw.prepare(
    'INSERT OR IGNORE INTO events (block, log_index, tx_hash, ts, contract, name, job_id, args) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertTx = db.raw.prepare('INSERT OR IGNORE INTO txs (tx_hash, sender, to_addr, status, block, ts) VALUES (?, ?, ?, ?, ?, ?)');
  const hasTx = db.raw.prepare('SELECT 1 FROM txs WHERE tx_hash = ?');
  const insertMove = db.raw.prepare(
    `INSERT OR IGNORE INTO advance_moves (job_id, ask_no, kind, actor, amount, suggested, cap, rate_bps, note_hash, tx_hash, block, log_index, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const closeAsk = db.raw.prepare("UPDATE advance_moves SET outcome = ? WHERE job_id = ? AND kind = 'ask' AND ask_no = ? AND outcome IS NULL");

  async function timestampOf(logEntry) {
    if (logEntry.blockTimestamp !== undefined && logEntry.blockTimestamp !== null) return Number(BigInt(logEntry.blockTimestamp));
    const key = logEntry.blockNumber;
    if (!blockTs.has(key)) {
      const block = await client.getBlock({ blockNumber: key });
      blockTs.set(key, Number(block.timestamp));
      if (blockTs.size > 5000) blockTs.delete(blockTs.keys().next().value);
    }
    return blockTs.get(key);
  }

  const noteOrNull = (h) => (h && h !== ZERO_HASH ? lower(h) : null);

  /// Recompute the stored display status after anything that can change it.
  function restatus(id) {
    const r = db.get('SELECT * FROM jobs WHERE job_id = ?', id);
    if (r) db.run('UPDATE jobs SET advance_status = ? WHERE job_id = ?', rowAdvanceStatus(r), id);
  }

  /// Apply one event to the jobs and advance_moves tables. Events arrive in chain order.
  function fold(e) {
    const a = e.args;
    const id = e.jobId;
    const job = () => db.get('SELECT operator, customer FROM jobs WHERE job_id = ?', id);
    switch (e.name) {
      case 'JobCreated':
        db.run(
          `INSERT OR IGNORE INTO jobs (job_id, customer, operator, price, budget, terms_hash, deadline, status, created_block, created_ts, created_tx)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Created', ?, ?, ?)`,
          id, lower(a.customer), lower(a.operator), a.customerPayment, a.maxOperatingBudget, lower(a.termsHash), Number(a.deadline), e.block, e.ts, e.txHash,
        );
        break;
      case 'JobPosted':
        // Posted by the customer, price already escrowed. No operator until someone claims it.
        db.run(
          `INSERT OR IGNORE INTO jobs (job_id, customer, operator, price, budget, terms_hash, deadline, status, customer_id, posted, created_block, created_ts, created_tx)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Posted', ?, 1, ?, ?, ?)`,
          id, lower(a.customer), ZERO_ADDRESS, a.customerPayment, a.maxOperatingBudget, lower(a.termsHash), Number(a.deadline), a.customerId, e.block, e.ts, e.txHash,
        );
        break;
      case 'JobClaimed':
        db.run('UPDATE jobs SET operator = ?, claimed_ts = ?, claimed_tx = ? WHERE job_id = ?', lower(a.operator), e.ts, e.txHash, id);
        break;
      case 'JobIdentityBound':
        db.run('UPDATE jobs SET operator_id = ?, customer_id = ? WHERE job_id = ?', a.operatorId, a.customerId, id);
        break;
      case 'JobFunded':
        db.run("UPDATE jobs SET status = 'Funded' WHERE job_id = ?", id);
        break;
      case 'WorkStarted':
        db.run("UPDATE jobs SET status = 'InProgress' WHERE job_id = ?", id);
        break;
      case 'ExpenseRecorded': {
        const row = db.get('SELECT expenses FROM jobs WHERE job_id = ?', id);
        if (row) db.run('UPDATE jobs SET expenses = ? WHERE job_id = ?', (BigInt(row.expenses) + BigInt(a.amount)).toString(), id);
        break;
      }
      case 'DeliverySubmitted':
        db.run("UPDATE jobs SET status = 'Delivered', delivery_hash = ?, delivered_ts = ? WHERE job_id = ?", lower(a.deliveryHash), e.ts, id);
        restatus(id); // delivery closes the asking window: an open ask lapses
        break;
      case 'DeliveryDisputed':
        db.run('UPDATE jobs SET disputed = 1 WHERE job_id = ?', id);
        break;
      case 'JobSettled':
        db.run(
          "UPDATE jobs SET status = 'Accepted', operator_net = ?, ended_ts = ?, ended_tx = ? WHERE job_id = ?",
          a.operatorNet, e.ts, e.txHash, id,
        );
        restatus(id);
        break;
      case 'SettlementRecorded':
        db.run('UPDATE jobs SET explicit_acceptance = ? WHERE job_id = ?', a.explicitCustomerAcceptance ? 1 : 0, id);
        break;
      case 'JobRefunded':
        db.run("UPDATE jobs SET status = 'Refunded', ended_ts = ?, ended_tx = ? WHERE job_id = ?", e.ts, e.txHash, id);
        restatus(id);
        break;
      case 'JobCancelled':
        db.run("UPDATE jobs SET status = 'Cancelled', ended_ts = ?, ended_tx = ? WHERE job_id = ?", e.ts, e.txHash, id);
        restatus(id);
        break;
      case 'AdvanceRequested': {
        // A new ask replaces any open one: its number goes stale and nobody can answer it.
        const j = job();
        const prev = db.get('SELECT advance_open_ask, advance_asks FROM jobs WHERE job_id = ?', id);
        if (prev && BigInt(prev.advance_open_ask) > 0n) closeAsk.run('replaced', id, prev.advance_asks);
        insertMove.run(id, Number(a.askNo), 'ask', j?.operator ?? ZERO_ADDRESS, a.amount, null, a.cap, Number(a.rateBps), noteOrNull(a.noteHash), e.txHash, e.block, e.logIndex, e.ts);
        db.run(
          "UPDATE jobs SET advance_open_ask = ?, advance_asks = ?, advance_cap = ?, advance_rate_bps = ?, advance_last_move = 'ask' WHERE job_id = ?",
          a.amount, Number(a.askNo), a.cap, Number(a.rateBps), id,
        );
        restatus(id);
        break;
      }
      case 'AdvanceDeclined': {
        const j = job();
        insertMove.run(id, Number(a.askNo), 'decline', j?.customer ?? ZERO_ADDRESS, a.asked, a.suggested, null, null, noteOrNull(a.noteHash), e.txHash, e.block, e.logIndex, e.ts);
        closeAsk.run('declined', id, Number(a.askNo));
        db.run("UPDATE jobs SET advance_open_ask = '0', advance_last_move = 'decline' WHERE job_id = ?", id);
        restatus(id);
        break;
      }
      case 'AdvanceReleased': {
        const j = job();
        insertMove.run(id, Number(a.askNo), 'release', j?.customer ?? ZERO_ADDRESS, a.amount, null, a.cap, Number(a.rateBps), noteOrNull(a.noteHash), e.txHash, e.block, e.logIndex, e.ts);
        closeAsk.run('released', id, Number(a.askNo));
        db.run(
          `UPDATE jobs SET advance_open_ask = '0', advance_released = ?, advance_released_tx = ?, advance_released_ts = ?, advance_cap = ?,
             advance_rate_bps = ?, advance_last_move = 'release' WHERE job_id = ?`,
          a.amount, e.txHash, e.ts, a.cap, Number(a.rateBps), id,
        );
        restatus(id);
        break;
      }
      case 'AdvanceWrittenOff':
        db.run('UPDATE jobs SET advance_penalty = ? WHERE job_id = ?', a.penalty ? 1 : 0, id);
        break;
      case 'CreditRepaymentRecorded':
        db.run('UPDATE jobs SET credited = ? WHERE job_id = ?', a.credited ? 1 : 0, id);
        break;
      // AdvanceSettled, CustomerSideWriteOffRecorded, RateChanged and the admin events are kept
      // in the events table only.
      default:
        break;
    }
  }

  async function indexRange(fromBlock, toBlock) {
    const logs = await logsClient.getLogs({ address: cfg.jobVault, fromBlock, toBlock });
    if (logs.length === 0) return 0;

    const decoded = [];
    const own = logs.filter((l) => lower(l.address) === lower(cfg.jobVault));
    for (const e of parseEventLogs({ abi: VAULT_ABI, logs: own, strict: false })) {
      decoded.push({
        block: Number(e.blockNumber),
        logIndex: Number(e.logIndex),
        txHash: e.transactionHash,
        contract: 'JobVault',
        name: e.eventName,
        jobId: e.args?.jobId ? lower(e.args.jobId) : null,
        args: plainArgs(e.args),
        ts: await timestampOf(e),
      });
    }
    decoded.sort((x, y) => x.block - y.block || x.logIndex - y.logIndex);

    // Who signed each transaction, what it called directly, and whether it succeeded (for the
    // gate count). A transaction routed through another contract has that contract as `to`.
    const newTxs = [...new Set(decoded.map((e) => e.txHash))].filter((h) => !hasTx.get(h));
    const receipts = await mapLimit(newTxs, 8, (hash) => client.getTransactionReceipt({ hash }));
    const tsByTx = new Map(decoded.map((e) => [e.txHash, e.ts]));

    db.tx(() => {
      for (const r of receipts) {
        insertTx.run(r.transactionHash, lower(r.from), lower(r.to) ?? null, r.status === 'success' ? 1 : 0, Number(r.blockNumber), tsByTx.get(r.transactionHash));
      }
      for (const e of decoded) {
        const res = insertEvent.run(e.block, e.logIndex, e.txHash, e.ts, e.contract, e.name, e.jobId, JSON.stringify(e.args));
        if (res.changes > 0) fold(e);
      }
    });
    return decoded.length;
  }

  async function syncOnce() {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const target = head - cfg.indexConfirmations;
    const last = db.meta.get('lastBlock');
    let from = last === null ? cfg.deploymentBlock : BigInt(last) + 1n;
    if (target < from) {
      // Nothing new to read, but the index did check the chain just now.
      db.meta.set('lastSyncAt', Math.floor(Date.now() / 1000));
      return { indexedThrough: last === null ? null : Number(last), head: Number(head), added: 0 };
    }

    let added = 0;
    const size = cfg.logChunkSize;
    while (from <= target) {
      // A few ranges at a time; each batch is committed before the next starts.
      const ranges = [];
      for (let i = 0; i < 4 && from <= target; i++) {
        const to = from + size - 1n > target ? target : from + size - 1n;
        ranges.push([from, to]);
        from = to + 1n;
      }
      // Never step over history the node cannot prove it has: an empty answer from a node
      // that dropped old logs looks exactly like "nothing happened".
      if (cfg.logCanary && head - ranges[0][0] > CANARY_DEPTH && !(await logsServedAt(logsClient, cfg, ranges[0][0]))) {
        throw new LogHistoryError(
          `The log RPC does not serve event logs as far back as block ${ranges[0][0]}. The index is stopped there so no events are skipped. Set logsRpcUrls (or FLOATLINE_LOGS_RPC_URL) to a node with full log history and restart.`,
        );
      }
      for (const [a, b] of ranges) added += await indexRange(a, b);
      db.meta.set('lastBlock', ranges[ranges.length - 1][1]);
    }
    db.meta.set('lastSyncAt', Math.floor(Date.now() / 1000));
    if (added > 0) log(`indexed ${added} events through block ${target}`);
    return { indexedThrough: Number(target), head: Number(head), added };
  }

  return {
    /// Bring the index up to date. Concurrent callers share one run.
    sync() {
      if (!running) {
        running = syncOnce()
          .then((r) => {
            lastError = null;
            return r;
          })
          .catch((err) => {
            lastError = err instanceof LogHistoryError ? err.message : `sync failed: ${err?.shortMessage ?? err?.message ?? err}`;
            throw err;
          })
          .finally(() => {
            running = null;
          });
      }
      return running;
    },
    state() {
      const last = db.meta.get('lastBlock');
      const at = db.meta.get('lastSyncAt');
      return { indexedThrough: last === null ? null : Number(last), lastSyncAt: at === null ? null : Number(at), indexError: lastError };
    },
  };
}
