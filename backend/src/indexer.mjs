// Event indexer: reads every JobVault log from the deployment block, stores it decoded, and
// folds it into the current state of each job and its negotiation (advance_moves).
//
// It is the only writer of the events, jobs, advance_moves and txs tables.
//
// Reorgs. The index reads only up to the chain's finalized block when the node reports one
// (BSC does), else up to the head minus INDEX_CONFIRMATIONS. Staying behind the head makes a
// reorg of indexed blocks unlikely, not impossible, so the hash of the last indexed block is
// saved and checked on every sync. When that block is no longer on the chain, the index rewinds
// REORG_WINDOW blocks: it deletes every row from those blocks, rebuilds the affected jobs from
// the events that remain, and reads the blocks again. A reorg deeper than REORG_WINDOW below
// the saved block is not detected.

import { parseEventLogs, toHex } from 'viem';
import { VAULT_ABI } from './abi.mjs';
import { lower, plainArgs, mapLimit, logsServedAt } from './chain.mjs';

// How far behind the head a range must be before its log history is checked.
const CANARY_DEPTH = 2000n;
// How many blocks are read again when the saved block has left the chain.
export const REORG_WINDOW = 64n;
// The operator of a posted job that nobody has claimed yet.
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
export const ZERO_HASH = `0x${'0'.repeat(64)}`;
// JobVault.CLAIM_START_GRACE: how long after a claim the customer may refund a claim left idle
// (spec 19, A15). A constant in the bytecode; the e2e test checks it against JobVault.
export const CLAIM_START_GRACE_S = 3600;

export class LogHistoryError extends Error {}

const ENDED = new Set(['Accepted', 'Refunded', 'Cancelled']);

/**
 * The display status of a job's early release (spec 19, A8). First match wins:
 * - WrittenOff: released > 0 and the job was Refunded;
 * - Settled: released > 0 and the job was Accepted;
 * - Released: released > 0;
 * - NoRelease: the job ended after at least one ask;
 * - Lapsed: openAsk > 0 and (the job was delivered, or it ended, or its deadline passed).
 *   Nothing can release the ask any more. A job delivered while an ask was open shows Lapsed:
 *   delivery closes the asking window. An ended job with an open ask has asks > 0, so it
 *   matches NoRelease above before it gets here;
 * - Asked: openAsk > 0 (the job is Funded or InProgress and before its deadline);
 * - Declined or Withdrawn, one slot: no ask is open and the last move was a decline by the
 *   customer (Declined) or a withdrawal by the operator of its own ask (Withdrawn);
 * - None.
 *
 * `now` is the chain's clock in seconds; without it the deadline is not considered.
 */
export function advanceStatus({ status, asks, openAsk, released, lastMove, deadline }, now = null) {
  if (BigInt(released ?? 0) > 0n) return status === 'Refunded' ? 'WrittenOff' : status === 'Accepted' ? 'Settled' : 'Released';
  if (ENDED.has(status) && asks > 0) return 'NoRelease';
  if (BigInt(openAsk ?? 0) > 0n) {
    const delivered = status === 'Delivered';
    const ended = ENDED.has(status);
    const pastDeadline = now !== null && now >= Number(deadline);
    // An ask can be opened only on a Funded or InProgress job, and such a job leaves that state
    // only by delivery or by ending, so these three cover every way the asking window closes.
    return delivered || ended || pastDeadline ? 'Lapsed' : 'Asked';
  }
  if (asks > 0 && lastMove === 'decline') return 'Declined';
  if (asks > 0 && lastMove === 'withdraw') return 'Withdrawn';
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

  const txOf = db.raw.prepare('SELECT sender, to_addr FROM txs WHERE tx_hash = ?');
  const vaultAddress = lower(cfg.jobVault);

  /// Who called JobVault in a transaction, as far as the index can tell: the sender when the
  /// transaction went to JobVault directly, else the contract it called (a Safe or a smart
  /// wallet that then called JobVault). Each transaction's receipt is stored before its events
  /// are folded, and a rebuild keeps the receipts of the blocks it keeps.
  function callerOf(txHash) {
    const t = txOf.get(txHash);
    if (!t) return null;
    return t.to_addr === vaultAddress ? t.sender : t.to_addr;
  }

  /// Why a job was refunded. JobRefunded carries no sender, so the reason comes from the events
  /// and the transaction around it, by JobVault's own rules for refund():
  /// - ruling: the Safe's resolveDispute, which emits DisputeResolved(jobId, true) just before
  ///   the refund in the same call;
  /// - operator: the job's operator called refund. Only the operator can refund a delivered job,
  ///   so a delivered job's refund is the operator's whoever sent it;
  /// - timeout: the customer or the Safe, at or after the deadline, on undelivered work;
  /// - idleClaim: the customer before the deadline (spec 19, A15), on a claimed posted job still
  ///   Funded (no WorkStarted) with nothing released, at least CLAIM_START_GRACE after the claim.
  /// Before the deadline JobVault accepts only the operator, or the customer on such an idle
  /// claim. So a refund before the deadline is `idleClaim` only when the caller by callerOf is the
  /// customer and those conditions held at that block; otherwise only the operator could have
  /// called, and it is `operator`. That covers a call routed through more than one contract,
  /// where callerOf is not the address JobVault saw: a customer's wallet that forwards into the
  /// operator's wallet looks like the customer here, but JobVault saw the operator.
  /// Runs before the JobRefunded fold changes the row, so `status` is the one the refund ended.
  function refundReason(e) {
    const r = db.get('SELECT status, operator, customer, deadline, posted, advance_released, claimed_ts FROM jobs WHERE job_id = ?', e.jobId);
    if (!r) return null;
    const ruled = db.get(
      `SELECT 1 AS x FROM events WHERE tx_hash = ? AND job_id = ? AND name = 'DisputeResolved'
         AND json_extract(args, '$.refunded') = 1 AND block = ? AND log_index < ?`,
      e.txHash, e.jobId, e.block, e.logIndex,
    );
    if (ruled) return 'ruling';
    if (r.status === 'Delivered') return 'operator';
    const caller = callerOf(e.txHash);
    if (caller === r.operator) return 'operator';
    if (e.ts >= r.deadline) return 'timeout';
    const idleOpen =
      r.posted === 1 && r.status === 'Funded' && BigInt(r.advance_released) === 0n && r.claimed_ts !== null && e.ts >= Number(r.claimed_ts) + CLAIM_START_GRACE_S;
    if (caller === r.customer && idleOpen) return 'idleClaim';
    return 'operator';
  }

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
        db.run(
          "UPDATE jobs SET status = 'Refunded', ended_ts = ?, ended_tx = ?, refund_reason = ? WHERE job_id = ?",
          e.ts, e.txHash, refundReason(e), id,
        );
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
      case 'AdvanceWithdrawn': {
        // The operator takes back its own open ask. No money moves, and the ask still counts
        // toward the 3 a job allows. A move in the thread, like a decline, but the operator's.
        const j = job();
        insertMove.run(id, Number(a.askNo), 'withdraw', j?.operator ?? ZERO_ADDRESS, a.amount, null, null, null, null, e.txHash, e.block, e.logIndex, e.ts);
        closeAsk.run('withdrawn', id, Number(a.askNo));
        db.run("UPDATE jobs SET advance_open_ask = '0', advance_last_move = 'withdraw' WHERE job_id = ?", id);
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

  /// The hash of a block on the read node's chain now, or null if it has no block at that height.
  async function hashAt(blockNumber) {
    const b = await client.request({ method: 'eth_getBlockByNumber', params: [toHex(blockNumber), false] });
    return b?.hash ? lower(b.hash) : null;
  }

  /// A local dev node (anvil, Hardhat, Ganache) answers the finalized tag with a block it makes
  /// up (anvil: the head minus 64), not with any real finality. Asked once per process.
  let devNodeOnce = null;
  function isDevNode() {
    devNodeOnce ??= client
      .request({ method: 'web3_clientVersion' })
      .then((v) => /^(anvil|hardhat|ganache)/i.test(String(v)))
      .catch(() => false);
    return devNodeOnce;
  }

  /// Where this sync stops. `indexFinality` (INDEX_FINALITY): 'auto' (the default) uses the
  /// chain's finalized block when the node reports one and is not a local dev node; 'finalized'
  /// uses it whenever the node reports one; 'confirmations' never does. Without a finalized
  /// block the index stops INDEX_CONFIRMATIONS blocks behind the head.
  async function indexTarget() {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const mode = cfg.indexFinality ?? 'auto';
    if (mode === 'finalized' || (mode === 'auto' && !(await isDevNode()))) {
      let finalized = null;
      try {
        finalized = await client.request({ method: 'eth_getBlockByNumber', params: ['finalized', false] });
      } catch {
        // The node does not know the tag.
      }
      if (finalized?.number) {
        const n = BigInt(finalized.number);
        return { head, target: n < head ? n : head, finality: 'finalized' };
      }
    }
    return { head, target: head - cfg.indexConfirmations, finality: 'confirmations' };
  }

  /// Delete every row from `fromBlock` on and rebuild the jobs those rows touched from the events
  /// that remain. `then` runs in the same database transaction.
  function dropFrom(fromBlock, then = () => {}) {
    const from = Number(fromBlock);
    db.tx(() => {
      const touched = db.all('SELECT DISTINCT job_id FROM events WHERE block >= ? AND job_id IS NOT NULL', from).map((r) => r.job_id);
      db.run('DELETE FROM events WHERE block >= ?', from);
      db.run('DELETE FROM advance_moves WHERE block >= ?', from);
      db.run('DELETE FROM txs WHERE block >= ?', from);
      for (const id of touched) {
        db.run('DELETE FROM jobs WHERE job_id = ?', id);
        db.run('DELETE FROM advance_moves WHERE job_id = ?', id);
        // The same fold the live index uses, over the job's events still on the chain.
        for (const row of db.all('SELECT * FROM events WHERE job_id = ? ORDER BY block, log_index', id)) {
          fold({ block: row.block, logIndex: row.log_index, txHash: row.tx_hash, ts: row.ts, name: row.name, jobId: row.job_id, args: JSON.parse(row.args) });
        }
      }
      then();
    });
    // A block at the same height on the new chain can have another timestamp.
    blockTs.clear();
  }

  /// Is the last indexed block still on the chain? If its hash changed (or no hash was saved),
  /// rewind the REORG_WINDOW blocks that end at it, and let this sync read them again.
  async function checkCanonical(head) {
    const last = db.meta.get('lastBlock');
    if (last === null) return null;
    const lastBlock = BigInt(last);
    // A node behind the index (or a chain that got shorter) cannot answer yet; nothing new is
    // read either. The hash is checked once the chain reaches the saved block again.
    if (lastBlock > head) return null;
    const saved = db.meta.get('lastBlockHash');
    const now = await hashAt(lastBlock);
    if (saved !== null && now === saved) return null;
    let from = lastBlock - REORG_WINDOW + 1n;
    if (from < cfg.deploymentBlock) from = cfg.deploymentBlock;
    let base = null;
    if (from > cfg.deploymentBlock) {
      const hash = await hashAt(from - 1n);
      if (!hash) throw new Error(`block ${from - 1n} is not on the read node`);
      base = { block: (from - 1n).toString(), hash };
    }
    dropFrom(from, () => {
      if (base) {
        db.meta.set('lastBlock', base.block);
        db.meta.set('lastBlockHash', base.hash);
      } else {
        db.run("DELETE FROM meta WHERE key IN ('lastBlock', 'lastBlockHash')");
      }
    });
    const why = saved === null ? 'no saved hash' : now === null ? 'no longer on the chain' : 'hash changed';
    log(`block ${lastBlock} ${why}: rewound to block ${from} to read it again`);
    return { block: Number(lastBlock), reason: why, rewoundFrom: Number(from) };
  }

  async function syncOnce() {
    const { head, target, finality } = await indexTarget();
    const reorg = await checkCanonical(head);
    const last = db.meta.get('lastBlock');
    let from = last === null ? cfg.deploymentBlock : BigInt(last) + 1n;
    // Rows past the saved block come from a sync that stopped part way. The chain may have
    // changed since, so those blocks are read again from scratch.
    if (db.get('SELECT 1 AS x FROM events WHERE block >= ? LIMIT 1', Number(from))) dropFrom(from);
    if (target < from) {
      // Nothing new to read, but the index did check the chain just now.
      db.meta.set('lastSyncAt', Math.floor(Date.now() / 1000));
      return { indexedThrough: last === null ? null : Number(last), head: Number(head), added: 0, finality, reorg };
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
      // The end block's hash is read before its logs. If the chain changes in between, the
      // saved hash no longer matches and the next sync reads these blocks again.
      const end = ranges[ranges.length - 1][1];
      const endHash = await hashAt(end);
      if (!endHash) throw new Error(`block ${end} is not on the read node yet`);
      for (const [a, b] of ranges) added += await indexRange(a, b);
      db.tx(() => {
        db.meta.set('lastBlock', end);
        db.meta.set('lastBlockHash', endHash);
      });
    }
    db.meta.set('lastSyncAt', Math.floor(Date.now() / 1000));
    if (added > 0) log(`indexed ${added} events through block ${target}`);
    return { indexedThrough: Number(target), head: Number(head), added, finality, reorg };
  }

  return {
    /// Bring the index up to date. Concurrent callers share one run. A run already in flight may
    /// have read the head before a transaction the caller knows of, so `fresh: true` waits that
    /// run out and then joins or starts one that began after this call.
    async sync({ fresh = false } = {}) {
      if (fresh && running) await running.catch(() => {});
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
