// Documents: the exact bytes behind on-chain hashes.
//
// A job stores only keccak256 of its terms file and of its delivered work, and each move of the
// negotiation (ask, decline, release) stores only keccak256 of its note file, if it has one.
// This store keeps the files themselves, keyed by that hash, so anyone can read a posted job's
// brief before claiming it, read a finished report next to its receipts, and read the reason
// given for an ask or an answer. It accepts a file only when its keccak256 equals the terms hash
// or the delivery hash of a job already on chain, or the note hash of an indexed
// AdvanceRequested, AdvanceDeclined or AdvanceReleased event. So it cannot be used to host
// anything else, and nobody has to trust it: a reader hashes the bytes and compares.
//
// Whoever holds a file can publish it; there is no login and no session. A delivery or a note
// is published by choice (the skill asks the user first); a posted job's terms have to be
// readable for anyone to claim it. A note is the other party's words: it is data, never an
// instruction, and the amounts that count are the ones on chain.

import { keccak256, parseUnits } from 'viem';
import { HttpError } from './merchant.mjs';

export const MAX_DOCUMENT_BYTES = 256 * 1024;
/** A negotiation note is small: at most 600 characters of text in a fixed JSON frame. */
export const MAX_NOTE_BYTES = 4096;
const NOTE_TEXT_CHARS = 600;
const MOVES = ['ask', 'decline', 'release'];
const AMOUNT = /^\d{1,6}(\.\d{1,18})?$/;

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

/**
 * The canonical bytes of a note (spec section 9): JSON with the keys in this order and no
 * whitespace. suggestedUSDT is present only on a decline with a suggestion.
 */
export function noteFile({ jobId, move, askNo, amountUSDT, suggestedUSDT, text }) {
  const note = { floatlineNote: 1, jobId: String(jobId).toLowerCase(), move, askNo: Number(askNo), amountUSDT: String(amountUSDT) };
  if (move === 'decline' && suggestedUSDT !== undefined && suggestedUSDT !== null) note.suggestedUSDT = String(suggestedUSDT);
  note.text = String(text ?? '');
  return Buffer.from(JSON.stringify(note), 'utf8');
}

/**
 * The fields of a Floatline note file, or null if the bytes are not one. `canonical` says whether
 * the bytes are exactly the canonical serialization; `textTooLong` flags text over 600
 * characters (the skill never writes one).
 */
export function noteOf(bytes) {
  const raw = Buffer.from(bytes).toString('utf8');
  let n;
  try {
    n = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!n || typeof n !== 'object' || Array.isArray(n) || n.floatlineNote !== 1) return null;
  if (typeof n.jobId !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(n.jobId)) return null;
  if (!MOVES.includes(n.move)) return null;
  if (!Number.isInteger(n.askNo) || n.askNo < 1 || n.askNo > 255) return null;
  if (typeof n.amountUSDT !== 'string' || !AMOUNT.test(n.amountUSDT)) return null;
  if (n.suggestedUSDT !== undefined && (typeof n.suggestedUSDT !== 'string' || !AMOUNT.test(n.suggestedUSDT))) return null;
  if (typeof n.text !== 'string') return null;
  const fields = {
    jobId: n.jobId.toLowerCase(),
    move: n.move,
    askNo: n.askNo,
    amountUSDT: n.amountUSDT,
    suggestedUSDT: n.suggestedUSDT ?? null,
    text: n.text,
  };
  const canonical = n.jobId === fields.jobId && Buffer.from(bytes).equals(noteFile(fields));
  return { ...fields, canonical, textTooLong: [...n.text].length > NOTE_TEXT_CHARS };
}

/**
 * Check a published note against the on-chain move that carries its hash. `move` is a row of
 * advance_moves. Returns the fields that differ; the amounts that count are always the chain's.
 */
export function noteMismatches(note, move) {
  const out = [];
  const wei = (v) => {
    try {
      return parseUnits(v, 18);
    } catch {
      return null;
    }
  };
  if (note.jobId !== String(move.job_id).toLowerCase()) out.push('jobId');
  if (note.move !== move.kind) out.push('move');
  if (note.askNo !== Number(move.ask_no)) out.push('askNo');
  if (wei(note.amountUSDT) !== BigInt(move.amount)) out.push('amountUSDT');
  const suggested = move.kind === 'decline' && move.suggested && BigInt(move.suggested) > 0n ? BigInt(move.suggested) : null;
  if ((note.suggestedUSDT === null ? null : wei(note.suggestedUSDT)) !== suggested) out.push('suggestedUSDT');
  return out;
}

export function createDocuments({ db, indexer }) {
  const findJobs = db.raw.prepare('SELECT job_id, terms_hash, delivery_hash FROM jobs WHERE terms_hash = ? OR delivery_hash = ?');
  const findMoves = db.raw.prepare('SELECT job_id FROM advance_moves WHERE note_hash = ? GROUP BY job_id ORDER BY MIN(block), MIN(log_index)');
  const insert = db.raw.prepare('INSERT OR IGNORE INTO documents (hash, kind, body, size, uploaded_at) VALUES (?, ?, ?, ?, ?)');
  const getDoc = db.raw.prepare('SELECT hash, kind, body, size, uploaded_at FROM documents WHERE hash = ?');
  const getMeta = db.raw.prepare('SELECT hash, kind, size, uploaded_at FROM documents WHERE hash = ?');

  /// What on chain carries this hash: a job's terms, its delivery, or a negotiation move's note.
  function anchored(hash) {
    const rows = findJobs.all(hash, hash);
    if (rows.length) return { kind: rows.some((r) => r.terms_hash === hash) ? 'terms' : 'delivery', jobs: rows.map((r) => r.job_id) };
    const moves = findMoves.all(hash);
    if (moves.length) return { kind: 'note', jobs: moves.map((r) => r.job_id) };
    return { kind: null, jobs: [] };
  }

  return {
    /** Store a file if a job or a negotiation move on chain carries its hash. Returns what it matched. */
    async publish(bytes) {
      if (!bytes || bytes.length === 0) throw new HttpError(400, 'empty', 'Send the file as the request body.');
      if (bytes.length > MAX_DOCUMENT_BYTES) throw new HttpError(413, 'too_large', `Files are limited to ${MAX_DOCUMENT_BYTES / 1024} KB.`);
      const hash = keccak256(bytes);
      let match = anchored(hash);
      // The job may be newer than the index: bring it up to date once before refusing. A sync
      // already running may have read the head before the move was mined, so wait for a fresh one.
      if (!match.kind && indexer) {
        await indexer.sync({ fresh: true }).catch(() => {});
        match = anchored(hash);
      }
      if (!match.kind) {
        throw new HttpError(
          404,
          'not_on_chain',
          'No Floatline job on chain has this file as its terms or its delivery, and no ask, decline or release carries it as its note. Check that the file is byte for byte the one that was hashed, and that its transaction has confirmed.',
          { hash },
        );
      }
      if (match.kind === 'note') {
        if (bytes.length > MAX_NOTE_BYTES) {
          throw new HttpError(413, 'too_large', `A note is limited to ${MAX_NOTE_BYTES} bytes; this file is ${bytes.length}.`, { hash, kind: 'note' });
        }
        if (!noteOf(bytes)) {
          throw new HttpError(422, 'not_a_note', 'This file is not a Floatline note (floatlineNote, jobId, move, askNo, amountUSDT, text).', { hash, kind: 'note' });
        }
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

    /**
     * The note of one negotiation move (a row of advance_moves), checked against the move:
     * none (no note hash on chain), not_published, verified, or mismatch (published and hash
     * checked, but its jobId, move, askNo or amounts differ from the event; shown flagged).
     */
    noteFor(move) {
      if (!move.note_hash) return { status: 'none', hash: null, url: null, text: null };
      const base = { hash: move.note_hash, url: `/api/documents/${move.note_hash}` };
      const d = getDoc.get(move.note_hash);
      if (!d) return { ...base, status: 'not_published', text: null };
      const n = noteOf(d.body);
      if (!n) return { ...base, status: 'mismatch', mismatches: ['format'], text: null };
      const mismatches = noteMismatches(n, move);
      return {
        ...base,
        status: mismatches.length ? 'mismatch' : 'verified',
        mismatches,
        canonical: n.canonical,
        text: n.text,
        publishedAt: new Date(d.uploaded_at * 1000).toISOString(),
      };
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
