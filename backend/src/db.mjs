// SQLite storage, using Node's built-in driver (no native module to compile).
//
// Most of this is a cache of public chain data. The indexer rebuilds events, jobs, advance
// moves and txs from the deployment block, but only through a node that keeps logs back that
// far (logsRpcUrls); on BSC it stops rather than skip a range it cannot verify. Handles shown
// next to addresses are read again from the registry when they are next needed.
//
// Two tables are not on chain, and deleting the file loses them:
// - redemptions: which payments already released a dataset. Without it a payment could be
//   redeemed again.
// - documents: the published terms, delivered files and negotiation notes. The chain keeps
//   only their hashes, so each file has to be published again by someone who still has it.
//
// The chain-derived tables carry a schema version. A file written by an older version (the
// two-contract index) has its chain-derived tables dropped and rebuilt from the chain on the
// next sync; redemptions and documents are kept.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// 4: withdrawn asks (advance_moves kind 'withdraw') and the reason of each refund.
export const SCHEMA_VERSION = '4-jobvault';

// Rebuilt from the chain whenever the schema version changes.
const CHAIN_TABLES = ['events', 'jobs', 'advance_moves', 'txs', 'holders'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Every JobVault log, decoded.
CREATE TABLE IF NOT EXISTS events (
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  tx_hash TEXT NOT NULL,
  ts INTEGER NOT NULL,
  contract TEXT NOT NULL,
  name TEXT NOT NULL,
  job_id TEXT,
  args TEXT NOT NULL,
  PRIMARY KEY (block, log_index)
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, block, log_index);
CREATE INDEX IF NOT EXISTS events_name ON events (name, block, log_index);
CREATE INDEX IF NOT EXISTS events_tx ON events (tx_hash);
CREATE INDEX IF NOT EXISTS events_operator_rates ON events (json_extract(args, '$.agentId'), block, log_index)
  WHERE name = 'RateChanged';

-- Current state of each job, folded from its events. Amounts are decimal strings in wei.
-- advance_status is the display status as far as events alone give it; the API adds the
-- clock (an open ask past the deadline shows as Lapsed).
CREATE TABLE IF NOT EXISTS jobs (
  job_id TEXT PRIMARY KEY,
  customer TEXT NOT NULL,
  operator TEXT NOT NULL,
  price TEXT NOT NULL,
  budget TEXT NOT NULL,
  terms_hash TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  status TEXT NOT NULL,
  operator_id TEXT,
  customer_id TEXT,
  created_block INTEGER NOT NULL,
  created_ts INTEGER NOT NULL,
  created_tx TEXT NOT NULL,
  expenses TEXT NOT NULL DEFAULT '0',
  delivery_hash TEXT,
  delivered_ts INTEGER,
  disputed INTEGER NOT NULL DEFAULT 0,
  advance_open_ask TEXT NOT NULL DEFAULT '0',
  advance_released TEXT NOT NULL DEFAULT '0',
  advance_asks INTEGER NOT NULL DEFAULT 0,
  advance_cap TEXT,
  advance_rate_bps INTEGER,
  advance_released_tx TEXT,
  advance_released_ts INTEGER,
  advance_last_move TEXT,
  advance_penalty INTEGER,
  advance_status TEXT NOT NULL DEFAULT 'None',
  operator_net TEXT,
  explicit_acceptance INTEGER,
  credited INTEGER,
  ended_ts INTEGER,
  ended_tx TEXT,
  -- Set on a Refunded job: operator, idleClaim, timeout or ruling (see refundReason in indexer.mjs).
  refund_reason TEXT,
  posted INTEGER NOT NULL DEFAULT 0,
  claimed_ts INTEGER,
  claimed_tx TEXT
);
CREATE INDEX IF NOT EXISTS jobs_operator ON jobs (operator);
CREATE INDEX IF NOT EXISTS jobs_customer ON jobs (customer);
CREATE INDEX IF NOT EXISTS jobs_operator_id ON jobs (operator_id);
CREATE INDEX IF NOT EXISTS jobs_customer_id ON jobs (customer_id);
CREATE INDEX IF NOT EXISTS jobs_created ON jobs (created_block DESC);

-- The negotiation: one row per ask, decline, release or withdrawal, in chain order. actor is the
-- job's operator (ask, withdraw) or customer (decline, release); the contract allows no one else.
-- amount is the ask, the declined or withdrawn ask, or the released amount. cap and rate_bps are
-- what the event carried (a decline or a withdrawal carries none). outcome, on an ask only:
-- replaced, declined, released or withdrawn once closed; NULL while open (the API shows an
-- unanswered ask past its window as lapsed).
CREATE TABLE IF NOT EXISTS advance_moves (
  job_id TEXT NOT NULL,
  ask_no INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ask', 'decline', 'release', 'withdraw')),
  actor TEXT NOT NULL,
  amount TEXT NOT NULL,
  suggested TEXT,
  cap TEXT,
  rate_bps INTEGER,
  note_hash TEXT,
  outcome TEXT,
  tx_hash TEXT NOT NULL,
  block INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (block, log_index)
);
CREATE INDEX IF NOT EXISTS advance_moves_job ON advance_moves (job_id, block, log_index);
CREATE INDEX IF NOT EXISTS advance_moves_note ON advance_moves (note_hash) WHERE note_hash IS NOT NULL;

-- One row per transaction that emitted a JobVault event: who signed it, what it called
-- directly (to_addr) and whether it succeeded. The 30-holder gate is counted from this.
CREATE TABLE IF NOT EXISTS txs (
  tx_hash TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  to_addr TEXT,
  status INTEGER NOT NULL,
  block INTEGER NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS txs_sender ON txs (sender);

-- Handles for addresses that appear on jobs, for display only. Address -> handle; there is no
-- lookup by name anywhere, and nothing is counted from this table.
CREATE TABLE IF NOT EXISTS holders (
  address TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  is_holder INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- Files whose keccak256 is on chain: a job's terms hash or delivery hash, or the note hash of
-- an ask, decline or release. Only anchored files are accepted, so this mirrors what the chain
-- points at. kind is terms, delivery or note.
CREATE TABLE IF NOT EXISTS documents (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  body BLOB NOT NULL,
  size INTEGER NOT NULL,
  uploaded_at INTEGER NOT NULL
);

-- Merchant: each USDT payment can release one dataset, once.
CREATE TABLE IF NOT EXISTS redemptions (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  receipt_hash TEXT NOT NULL UNIQUE,
  dataset_id TEXT NOT NULL,
  payer TEXT NOT NULL,
  amount TEXT NOT NULL,
  redeemed_at INTEGER NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);
`;

export function openDb(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const version = db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get()?.value ?? null;
  if (version !== SCHEMA_VERSION) {
    // An index from an older schema: drop what the chain can rebuild, keep the rest.
    for (const t of CHAIN_TABLES) db.exec(`DROP TABLE IF EXISTS ${t}`);
    db.exec("DELETE FROM meta WHERE key IN ('lastBlock', 'lastBlockHash', 'lastSyncAt')");
  }
  db.exec(SCHEMA);
  db.prepare("INSERT INTO meta (key, value) VALUES ('schemaVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(SCHEMA_VERSION);

  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?');
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

  return {
    raw: db,
    meta: {
      get: (key) => getMeta.get(key)?.value ?? null,
      set: (key, value) => setMeta.run(key, String(value)),
    },
    all: (sql, ...params) => db.prepare(sql).all(...params),
    get: (sql, ...params) => db.prepare(sql).get(...params),
    run: (sql, ...params) => db.prepare(sql).run(...params),
    tx(fn) {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },
    close: () => db.close(),
  };
}
