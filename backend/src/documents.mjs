// Documents: the exact bytes behind a job's on-chain hashes.
//
// A job stores only keccak256 of its terms file and of its delivered work. This store keeps the
// files themselves, keyed by that hash, so anyone can read a posted job's brief before claiming it
// and read a finished report next to its receipts. It accepts a file only when its keccak256
// equals the terms hash or the delivery hash of a job already on chain, so it cannot be used to
// host anything else, and nobody has to trust it: a reader hashes the bytes and compares.
//
// Whoever holds a job's file can publish it. A delivery is published by choice (the skill asks
// the user first); a posted job's terms have to be readable for anyone to claim it.

import { keccak256 } from 'viem';
import { HttpError } from './merchant.mjs';

export const MAX_DOCUMENT_BYTES = 256 * 1024;

// What the site shows of a brief. Each field is cut to a sane length; the full file stays
// available byte for byte.
const LIMITS = { title: 160, deliverable: 2000, criterion: 600, criteria: 20 };

/** The parts of a Floatline terms file a reader needs, or null if the file is not one. */
export function briefOf(bytes) {
  let t;
  try {
    t = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
  if (!t || typeof t !== 'object' || t.floatlineTerms !== 1) return null;
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
  const criteria = Array.isArray(t.acceptanceCriteria)
    ? t.acceptanceCriteria.filter((c) => typeof c === 'string').slice(0, LIMITS.criteria).map((c) => c.slice(0, LIMITS.criterion))
    : [];
  return {
    title: str(t.title, LIMITS.title),
    deliverable: str(t.deliverable, LIMITS.deliverable),
    acceptanceCriteria: criteria,
    // Whatever the file says about money is the customer's wording; the chain's figures win.
    priceUSDT: str(t.priceUSDT, 32),
    budgetUSDT: str(t.budgetUSDT, 32),
  };
}

/**
 * The start of a delivered text file, as plain text without Markdown marks, for a list row. A
 * report with an "Answer" section is quoted from there; otherwise from its first lines.
 */
export function excerptOf(bytes, n = 280) {
  let lines = Buffer.from(bytes).toString('utf8').replace(/\r\n/g, '\n').split('\n');
  const answer = lines.findIndex((l) => /^#{1,3}\s+answer\s*$/i.test(l.trim()));
  if (answer >= 0) {
    const rest = lines.slice(answer + 1);
    const end = rest.findIndex((l) => /^#/.test(l));
    lines = end >= 0 ? rest.slice(0, end) : rest;
  }
  const text = lines
    .filter((l) => l.trim() && !/^#/.test(l) && !/^\|/.test(l) && !/^```/.test(l))
    .join(' ')
    .replace(/[*_`>]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > n ? `${text.slice(0, n - 1).replace(/\s+\S*$/, '')}…` : text;
}

export function createDocuments({ db, indexer }) {
  const findJobs = db.raw.prepare('SELECT job_id, terms_hash, delivery_hash FROM jobs WHERE terms_hash = ? OR delivery_hash = ?');
  const insert = db.raw.prepare('INSERT OR IGNORE INTO documents (hash, kind, body, size, uploaded_at) VALUES (?, ?, ?, ?, ?)');
  const getDoc = db.raw.prepare('SELECT hash, kind, body, size, uploaded_at FROM documents WHERE hash = ?');
  const getMeta = db.raw.prepare('SELECT hash, kind, size, uploaded_at FROM documents WHERE hash = ?');

  function anchored(hash) {
    const rows = findJobs.all(hash, hash);
    const kind = rows.some((r) => r.terms_hash === hash) ? 'terms' : rows.length ? 'delivery' : null;
    return { kind, jobs: rows.map((r) => r.job_id) };
  }

  return {
    /** Store a file if a job on chain carries its hash. Returns what it matched. */
    async publish(bytes) {
      if (!bytes || bytes.length === 0) throw new HttpError(400, 'empty', 'Send the file as the request body.');
      if (bytes.length > MAX_DOCUMENT_BYTES) throw new HttpError(413, 'too_large', `Files are limited to ${MAX_DOCUMENT_BYTES / 1024} KB.`);
      const hash = keccak256(bytes);
      let match = anchored(hash);
      // The job may be newer than the index: bring it up to date once before refusing.
      if (!match.kind && indexer) {
        await indexer.sync().catch(() => {});
        match = anchored(hash);
      }
      if (!match.kind) {
        throw new HttpError(
          404,
          'not_on_chain',
          'No Floatline job on chain has this file as its terms or its delivery. Check that the file is byte for byte the one that was hashed, and that its transaction has confirmed.',
          { hash },
        );
      }
      const res = insert.run(hash, match.kind, Buffer.from(bytes), bytes.length, Math.floor(Date.now() / 1000));
      return { ok: true, hash, kind: match.kind, size: bytes.length, jobs: match.jobs, alreadyPublished: res.changes === 0 };
    },

    /** The stored file, or null. */
    get(hash) {
      return getDoc.get(String(hash).toLowerCase()) ?? null;
    },

    /** What is published for a job: its brief and its delivered work, each with where to read it. */
    forJob(row) {
      const meta = (h) => (h ? getMeta.get(h) : null);
      const terms = meta(row.terms_hash);
      const delivery = meta(row.delivery_hash);
      const view = (m) => (m ? { hash: m.hash, size: m.size, publishedAt: new Date(m.uploaded_at * 1000).toISOString(), url: `/api/documents/${m.hash}` } : null);
      let brief = null;
      if (terms) brief = briefOf(getDoc.get(terms.hash).body);
      return { terms: view(terms), delivery: view(delivery), brief };
    },

    /** Just the brief's title, for list rows. */
    titleOf(termsHash) {
      const d = termsHash ? getDoc.get(termsHash) : null;
      return d ? (briefOf(d.body)?.title ?? null) : null;
    },

    excerpt(deliveryHash) {
      const d = deliveryHash ? getDoc.get(deliveryHash) : null;
      return d ? excerptOf(d.body) : null;
    },
  };
}
