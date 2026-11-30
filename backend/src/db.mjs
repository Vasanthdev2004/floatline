// SQLite storage, using Node's built-in driver (no native module to compile).
//
// Most of this is a cache of public chain data. The indexer rebuilds events, jobs and txs
// from the deployment block, but only through a node that keeps logs back that far
// (logsRpcUrls); on BSC it stops rather than skip a range it cannot verify. Holder lookups
// are read again from the registry when they are next needed.
//
// Two tables are not on chain, and deleting the file loses them:
// - redemptions: which payments already released a dataset. Without it a payment could be
//   redeemed again.
// - documents: the published terms and delivered files. The chain keeps only their hashes, so
//   each file has to be published again by someone who still has it.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Every JobVault / FloatPool log, decoded.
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

-- Current state of each job, folded from its events.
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
  advance_status TEXT NOT NULL DEFAULT 'None',
  advance_principal TEXT,
  advance_fee TEXT,
  advance_rate_bps INTEGER,
  advance_repaid TEXT,
  operator_net TEXT,
  explicit_acceptance INTEGER,
  credited INTEGER,
  ended_ts INTEGER,
  ended_tx TEXT,
  posted INTEGER NOT NULL DEFAULT 0,
  claimed_ts INTEGER,
  claimed_tx TEXT
);
CREATE INDEX IF NOT EXISTS jobs_operator ON jobs (operator);
CREATE INDEX IF NOT EXISTS jobs_customer ON jobs (customer);
CREATE INDEX IF NOT EXISTS jobs_created ON jobs (created_block DESC);

-- One row per transaction that emitted a Floatline event: who sent it and to which contract.
-- This is what the 30-holder gate is counted from.
CREATE TABLE IF NOT EXISTS txs (
  tx_hash TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  to_addr TEXT,
  block INTEGER NOT NULL,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS txs_sender ON txs (sender);

-- Agent ID lookups for addresses that appear on jobs. Address -> handle only; there is no
-- lookup by name anywhere.
CREATE TABLE IF NOT EXISTS holders (
  address TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  is_holder INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL
);

-- Files whose keccak256 is a job's terms hash or delivery hash: briefs and delivered reports.
-- Only files anchored on chain are accepted, so this is a mirror of what jobs point at.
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
  db.exec(SCHEMA);
  // Columns added after the first schema: an index file from before them gains them here.
  const have = new Set(db.prepare('PRAGMA table_info(jobs)').all().map((c) => c.name));
  for (const [name, type] of [['posted', 'INTEGER NOT NULL DEFAULT 0'], ['claimed_ts', 'INTEGER'], ['claimed_tx', 'TEXT']]) {
    if (!have.has(name)) db.exec(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`);
  }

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
