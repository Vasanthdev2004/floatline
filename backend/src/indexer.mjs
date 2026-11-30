// Event indexer: reads every JobVault and FloatPool log from the deployment block, stores it
// decoded, and folds it into the current state of each job.
//
// It is the only writer of the events, jobs and txs tables. It stays a few blocks behind the
// chain head so it never records a log that a reorg could remove.

import { parseEventLogs } from 'viem';
import { VAULT_ABI, POOL_ABI } from './abi.mjs';
import { lower, plainArgs, mapLimit, logsServedAt } from './chain.mjs';

// How far behind the head a range must be before its log history is checked.
const CANARY_DEPTH = 2000n;
// The operator of a posted job that nobody has claimed yet.
export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export class LogHistoryError extends Error {}

export function createIndexer({ cfg, db, client, logsClient = client, log = () => {} }) {
  let lastError = null;
  const vault = lower(cfg.jobVault);
  const pool = lower(cfg.floatPool);
  let running = null;
  const blockTs = new Map();

  const insertEvent = db.raw.prepare(
    'INSERT OR IGNORE INTO events (block, log_index, tx_hash, ts, contract, name, job_id, args) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertTx = db.raw.prepare('INSERT OR IGNORE INTO txs (tx_hash, sender, to_addr, block, ts) VALUES (?, ?, ?, ?, ?)');
  const hasTx = db.raw.prepare('SELECT 1 FROM txs WHERE tx_hash = ?');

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

  /// Apply one event to the jobs table. Events arrive in chain order.
  function fold(e) {
    const a = e.args;
    const id = e.jobId;
    switch (e.name) {
      case 'JobCreated':
        db.run(
          `INSERT OR IGNORE INTO jobs (job_id, customer, operator, price, budget, terms_hash, deadline, status, created_block, created_ts, created_tx)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Created', ?, ?, ?)`,
          id, lower(a.customer), lower(a.operator), a.customerPayment, a.maxOperatingBudget, a.termsHash, Number(a.deadline), e.block, e.ts, e.txHash,
        );
        break;
      case 'JobPosted':
        // Posted by the customer, price already escrowed. No operator until someone claims it.
        db.run(
          `INSERT OR IGNORE INTO jobs (job_id, customer, operator, price, budget, terms_hash, deadline, status, customer_id, posted, created_block, created_ts, created_tx)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'Posted', ?, 1, ?, ?, ?)`,
          id, lower(a.customer), ZERO_ADDRESS, a.customerPayment, a.maxOperatingBudget, a.termsHash, Number(a.deadline), a.customerId, e.block, e.ts, e.txHash,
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
        db.run("UPDATE jobs SET status = 'Delivered', delivery_hash = ?, delivered_ts = ? WHERE job_id = ?", a.deliveryHash, e.ts, id);
        break;
      case 'DeliveryDisputed':
        db.run('UPDATE jobs SET disputed = 1 WHERE job_id = ?', id);
        break;
      case 'JobSettled':
        db.run(
          "UPDATE jobs SET status = 'Accepted', advance_repaid = ?, operator_net = ?, ended_ts = ?, ended_tx = ? WHERE job_id = ?",
          a.advanceRepaid, a.operatorNet, e.ts, e.txHash, id,
        );
        break;
      case 'SettlementRecorded':
        db.run('UPDATE jobs SET explicit_acceptance = ? WHERE job_id = ?', a.explicitCustomerAcceptance ? 1 : 0, id);
        break;
      case 'JobRefunded':
        db.run("UPDATE jobs SET status = 'Refunded', ended_ts = ?, ended_tx = ? WHERE job_id = ?", e.ts, e.txHash, id);
        break;
      case 'JobCancelled':
        db.run("UPDATE jobs SET status = 'Cancelled', ended_ts = ?, ended_tx = ? WHERE job_id = ?", e.ts, e.txHash, id);
        break;
      case 'AdvanceIssued':
        db.run(
          "UPDATE jobs SET advance_status = 'Issued', advance_principal = ?, advance_fee = ?, advance_rate_bps = ? WHERE job_id = ?",
          a.principal, a.fee, Number(a.rateBps), id,
        );
        break;
      case 'AdvanceRepaid':
        db.run("UPDATE jobs SET advance_status = 'Repaid' WHERE job_id = ?", id);
        break;
      case 'AdvanceWrittenOff':
        db.run("UPDATE jobs SET advance_status = 'WrittenOff' WHERE job_id = ?", id);
        break;
      case 'CreditRepaymentRecorded':
        db.run('UPDATE jobs SET credited = ? WHERE job_id = ?', a.credited ? 1 : 0, id);
        break;
      default:
        break;
    }
  }

  async function indexRange(fromBlock, toBlock) {
    const logs = await logsClient.getLogs({ address: [cfg.jobVault, cfg.floatPool], fromBlock, toBlock });
    if (logs.length === 0) return 0;

    const decoded = [];
    for (const [contract, address, abi] of [['JobVault', vault, VAULT_ABI], ['FloatPool', pool, POOL_ABI]]) {
      const own = logs.filter((l) => lower(l.address) === address);
      for (const e of parseEventLogs({ abi, logs: own, strict: false })) {
        decoded.push({
          block: Number(e.blockNumber),
          logIndex: Number(e.logIndex),
          txHash: e.transactionHash,
          contract,
          name: e.eventName,
          jobId: e.args?.jobId ?? null,
          args: plainArgs(e.args),
          ts: await timestampOf(e),
        });
      }
    }
    decoded.sort((x, y) => x.block - y.block || x.logIndex - y.logIndex);

    // Who sent each transaction, and to which contract (for the gate count).
    const newTxs = [...new Set(decoded.map((e) => e.txHash))].filter((h) => !hasTx.get(h));
    const receipts = await mapLimit(newTxs, 8, (hash) => client.getTransactionReceipt({ hash }));
    const tsByTx = new Map(decoded.map((e) => [e.txHash, e.ts]));

    db.tx(() => {
      for (const r of receipts) insertTx.run(r.transactionHash, lower(r.from), lower(r.to), Number(r.blockNumber), tsByTx.get(r.transactionHash));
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
