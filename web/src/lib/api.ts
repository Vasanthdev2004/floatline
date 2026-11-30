"use client";

import { useEffect, useState } from "react";
import { keccak_256 } from "@noble/hashes/sha3";

// Everything the site shows comes from the Floatline backend's read-only API (backend/src/api.mjs,
// served by backend/src/server.mjs). No route takes a name: lookups are by 0x address or job ID only.
//
// Routes, and the type each one returns:
//   GET /health                                         Health
//   GET /catalog                                        Catalog
//   GET /api/stats                                      Stats
//   GET /api/jobs?status=&party=&advance=&limit=&offset= JobsList  (status: open or a JobStatus;
//                                                                 advance: an AdvanceStatus)
//   GET /api/jobs/featured                              FeaturedSettlement
//   GET /api/jobs/:jobId                                JobDetail (the job page and a report page)
//   GET /api/credit/:address                            Credit
//   GET /api/rules                                      Rules
//   GET /api/gate                                       GateInfo
//   GET /api/quote?operator=&price=&customer=&budget=   Quote
//   GET /api/reports?limit=                             Reports
//   GET /api/documents/:hash                            the file's bytes (read with useDocument)
//   GET /api/pool                                       301 to /api/rules: the pool is gone
// A failed read answers { ok: false, error, message } with 400, 404, 429, 500 or 503; getJson
// turns it into a Problem.

// Where the API lives. In development it defaults to the local demo (npm run demo in backend/). A
// production build without NEXT_PUBLIC_API_URL has no API yet: every read then answers "not deployed",
// and the site never asks a visitor's own machine.
export const API_URL = (
  process.env.NEXT_PUBLIC_API_URL || (process.env.NODE_ENV === "development" ? "http://localhost:8787" : "")
).replace(/\/+$/, "");

/** A link to a path the API gave (a document's or a note's `url` is a path such as /api/documents/0x…). */
export const apiHref = (path: string | null | undefined): string | null => (path && API_URL ? `${API_URL}${path}` : null);

/** A token amount: rounded to cents, exact, and in wei (18 decimals). */
export type Amount = { usdt: string; exact: string; wei: string };
/** An address on chain, with the handle it holds now (for reading only). `url` is null without an explorer. */
export type Party = { address: string; agentId: string | null; url: string | null };
/** How fresh the event index is. `lastSyncAt` is in seconds. */
export type Meta = { indexedThrough?: number | null; lastSyncAt?: number | null; indexError?: string | null };

// Posted: the customer posted the job with the price already in escrow, and no operator has claimed it yet.
export type JobStatus = "Created" | "Funded" | "InProgress" | "Delivered" | "Accepted" | "Refunded" | "Cancelled" | "Posted";

/**
 * The display status of a job's early payment (spec 19, A8). First match wins: WrittenOff (released,
 * job Refunded), Settled (released, job Accepted), Released, NoRelease (job ended after an ask),
 * Lapsed (an ask is open but the deadline passed or the work was delivered), Asked (an ask is open),
 * Declined (the last move was a decline), None. Words for each are in lib/negotiation.ts.
 */
export type AdvanceStatus = "None" | "Asked" | "Declined" | "Released" | "Settled" | "WrittenOff" | "Lapsed" | "NoRelease";

/** Which term of min(price × rate, headroom, budget) set the cap. A tie is named budget, then headroom, then rate. */
export type LimitedBy = "rate" | "headroom" | "budget";

/**
 * A job's early payment, in short: part of the customer's own escrowed price, released by the
 * customer. `cap` and `rateBps` are the ones the latest ask or the release carried.
 */
export type Advance = {
  status: AdvanceStatus;
  asks: number;
  openAsk: Amount;
  released: Amount;
  cap: Amount | null;
  rateBps: number | null;
  releasedAt: string | null;
  releasedTx: string | null;
  releasedTxUrl: string | null;
};

/** Only on an Accepted job. `releasedEarly + operatorNet` is the price. */
export type Settlement = { releasedEarly: Amount; operatorNet: Amount; acceptedByCustomer: boolean; credited: boolean };
/** Only on a Refunded job. `customerAmount + writtenOff` is the price; `penalty` when the write-off cut the rate. */
export type Refund = { customerAmount: Amount; writtenOff: Amount; penalty: boolean };

export type Job = {
  jobId: string;
  status: JobStatus;
  customer: Party;
  // null on a posted job nobody has claimed yet
  operator: Party | null;
  price: Amount;
  budget: Amount;
  expensesRecorded: Amount;
  termsHash: string;
  deliveryHash: string | null;
  deadline: string;
  createdAt: string;
  createdTx: string;
  createdTxUrl: string | null;
  // posted jobs: posted by the customer, then claimed by any other Agent ID holder
  posted: boolean;
  claimedAt: string | null;
  claimedTx: string | null;
  claimedTxUrl: string | null;
  deliveredAt: string | null;
  disputed: boolean;
  endedAt: string | null;
  endedTx: string | null;
  endedTxUrl: string | null;
  advance: Advance;
  settlement: Settlement | null;
  refund: Refund | null;
  // the brief's title, when its terms file is published
  title: string | null;
  // only while the status is Posted: can it still be claimed, and its whole brief, for the board
  claimable?: boolean;
  brief?: Brief | null;
};

/** A published file: the bytes behind a hash on chain (GET /api/documents/:hash). `url` is a path; see apiHref. */
export type Doc = { hash: string; size: number; publishedAt: string; url: string };
/** What a terms file asks for, as the customer wrote it. */
export type Brief = { title: string | null; deliverable: string | null; acceptanceCriteria: string[]; priceUSDT: string | null; budgetUSDT: string | null };
export type Documents = { terms: Doc | null; delivery: Doc | null; brief: Brief | null };

/** The operator's rate before and after a credited settlement. */
export type CreditChange = { beforeBps: number; afterBps: number };

/** GET /api/reports: delivered work whose file is published, newest first. */
export type ReportRow = Job & { brief: Brief | null; excerpt: string | null; creditChange: CreditChange | null };
export type Reports = Meta & { total: number; reports: ReportRow[] };

export type TimelineEvent = {
  event: string;
  contract: string;
  at: string | null;
  block: number;
  logIndex: number;
  tx: string;
  txUrl: string | null;
  args: Record<string, unknown>;
};

// ── the negotiation ──

/**
 * A move's note, checked by the API against the hash on chain and against the move itself.
 *   none           no note hash on chain
 *   not_published  a hash on chain, but nobody has published the file
 *   mismatch       published, but its jobId, move, askNo or amounts differ from the event (or it is not a
 *                  note file: mismatches ["format"], no text); show it flagged "does not match this move"
 *   verified       published and it matches the move
 * The browser re-hashes the bytes (useDocument(note.hash)) before it shows the text.
 */
export type NoteStatus = "none" | "not_published" | "mismatch" | "verified";
export type NoteMismatch = "format" | "jobId" | "move" | "askNo" | "amountUSDT" | "suggestedUSDT";
export type Note = {
  status: NoteStatus;
  hash: string | null;
  /** A path, /api/documents/0x…; see apiHref. */
  url: string | null;
  text: string | null;
  /** Present once the file is published. */
  mismatches?: NoteMismatch[];
  /** Present when the file parsed as a note: the bytes are the canonical form. */
  canonical?: boolean;
  publishedAt?: string;
};

/** How an ask ended: open (can still be answered), replaced by a newer ask, declined, released, or lapsed. */
export type AskOutcome = "open" | "replaced" | "declined" | "released" | "lapsed";

type MoveBase = {
  type: "move";
  askNo: number;
  actor: Party;
  amount: Amount;
  note: Note;
  at: string | null;
  block: number;
  logIndex: number;
  tx: string;
  txUrl: string | null;
};
/** The operator asks for `amount` early. `cap` and `rateBps` are JobVault's at that block. */
export type AskMove = MoveBase & {
  kind: "ask";
  role: "operator";
  cap: Amount;
  rateBps: number;
  outcome: AskOutcome;
  /** The ask is at exactly the amount the customer's last decline suggested. */
  acceptsSuggestion: boolean;
  label: "Replaced" | "Lapsed" | "Accepted the suggestion" | `Ask #${number}`;
};
/** The customer declines ask `askNo`, maybe suggesting a lower amount. A decline carries no cap or rate. */
export type DeclineMove = MoveBase & {
  kind: "decline";
  role: "customer";
  cap: null;
  rateBps: null;
  /** The amount asked; the same as `amount`. */
  asked: Amount;
  suggested: Amount | null;
  label: "Declined" | `Suggested ${string}`;
};
/** The customer releases `amount` of ask `askNo` from escrow to the operator. `cap` is the cap before the money moved. */
export type ReleaseMove = MoveBase & {
  kind: "release";
  role: "customer";
  cap: Amount;
  rateBps: number;
  asked: Amount;
  /** Less than the ask was released. */
  part: boolean;
  label: "Released all" | "Released part";
};
export type ThreadMove = AskMove | DeclineMove | ReleaseMove;
export type MoveKind = ThreadMove["kind"];

type SystemBase = { type: "system"; at: string | null; block: number; logIndex: number; tx: string; txUrl: string | null };
/** A line in the thread for something other than a negotiation move. */
export type ThreadSystem = SystemBase &
  (
    | { kind: "funded"; amount: Amount }
    | { kind: "started" }
    | { kind: "delivered" }
    | { kind: "disputed" }
    | { kind: "ruling"; refunded: boolean }
    | { kind: "settled"; releasedEarly: Amount; operatorNet: Amount }
    | { kind: "refunded"; customerAmount: Amount }
    | { kind: "writtenOff"; amount: Amount; penalty: boolean }
  );
export type SystemKind = ThreadSystem["kind"];
/** The thread, in chain order: every ask, decline and release, with system lines between them. */
export type ThreadEntry = ThreadMove | ThreadSystem;

/** Why no ask is possible now (spec 19, A5); 0 means an ask is possible. Words in lib/negotiation.ts. */
export type AskBlocker = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
/** Why no release is possible now (spec 19, A5); 0 means a release is possible. */
export type ReleaseBlocker = 0 | 1 | 2 | 3 | 4 | 6 | 8 | 9;

/**
 * JobVault.releasable, read live. `cap` = min(byRate, headroom, budget). A release of the open ask can
 * be from `minRelease` to `maxRelease` (both 0 when no release is possible). On a job that is not
 * Funded or InProgress (askBlocker 1 or 2) every amount is 0 and `limitedBy` is null.
 */
export type Releasable = {
  cap: Amount;
  byRate: Amount;
  headroom: Amount;
  budget: Amount;
  rateBps: number;
  minRelease: Amount;
  maxRelease: Amount;
  askBlocker: AskBlocker;
  releaseBlocker: ReleaseBlocker;
  askBlockedBecause: string | null;
  releaseBlockedBecause: string | null;
  limitedBy: LimitedBy | null;
};

/** What each side would end with if the operator walked away now. */
export type WalkAway = { customerRecovers: Amount; keptByOperator: Amount };

export type Negotiation = {
  status: AdvanceStatus;
  asks: number;
  maxAsks: number;
  openAsk: Amount;
  /** The number of the open ask; null when none is open. */
  openAskNo: number | null;
  released: Amount;
  /** What JobVault still holds for this job: 0 once it has ended. */
  inEscrow: Amount;
  /** Only while the job is Funded, InProgress or Delivered. */
  ifWalkAway: WalkAway | null;
  /** null when the live read failed. */
  releasableNow: Releasable | null;
  thread: ThreadEntry[];
};

/** The operator's Agent ID record, by the ID snapshotted on the job (the one the cap uses). */
export type OperatorRecord = {
  agentIdHash: string;
  rateBps: number;
  limit: Amount;
  headroom: Amount;
  outstanding: Amount;
  lostPrincipal: Amount;
  creditedSettlements: number;
  creditedFromCustomers: number;
  settledWithRelease: number;
  settledJobs: number;
  writeOffs: number;
  penalties: number;
};
/** The customer's side of an Agent ID: what it did as a customer, credits it granted, write-offs it took. */
export type CustomerRecord = {
  agentIdHash: string;
  jobsFundedOrPosted: number;
  accepted: number;
  finalized: number;
  disputed: number;
  refunded: number;
  declines: number;
  releasesGranted: number;
  releasedTotal: Amount;
  creditsGranted: number;
  writeOffs: number;
  lostPrincipal: Amount;
};
/** operator is null on a posted job nobody has claimed. */
export type Records = { operator: OperatorRecord | null; customer: CustomerRecord | null };

/** One USDT transfer inside a transaction, in log order, with the job's parties named. */
export type TransferLabel = "JobVault" | "Operator" | "Customer";
export type Transfer = {
  order: number;
  logIndex: number;
  from: string;
  fromLabel: TransferLabel | null;
  to: string;
  toLabel: TransferLabel | null;
  amount: Amount;
};
export type ReceiptStep = { kind: "release" | "settlement" | "refund"; tx: string; txUrl: string | null; at: string | null; transfers: Transfer[] };
/**
 * How the money left JobVault on an ended job: the early release (if any), then the settlement or
 * refund. `tx`, `at` and `transfers` are the last step's. `paidOut` sums what left JobVault across
 * the steps; `addsUpToPrice` says it equals the price.
 */
export type Receipt = {
  kind: "settlement" | "refund";
  tx: string;
  txUrl: string | null;
  at: string | null;
  transfers: Transfer[];
  steps: ReceiptStep[];
  paidOut: Amount;
  addsUpToPrice: boolean;
};

export type JobDetail = Job &
  Meta & {
    operatorAgentIdHash: string | null;
    customerAgentIdHash: string | null;
    negotiation: Negotiation;
    records: Records;
    timeline: TimelineEvent[];
    receipt: Receipt | null;
    creditChange: CreditChange | null;
    documents: Documents;
  };

export type FeaturedSettlement = Meta & { job: JobDetail | null };

export type JobsList = Meta & { total: number; limit: number; offset: number; jobs: Job[] };

export type Stats = Meta & {
  jobs: { total: number; byStatus: Record<JobStatus, number>; byAdvanceStatus: Record<AdvanceStatus, number> };
  holdersInteracted: number;
  gate: { count: number; target: number; reached: boolean };
  advances: {
    jobsWithAsk: number;
    asks: number;
    declines: number;
    declinesWithSuggestion: number;
    releases: number;
    releasesInFull: number;
    settled: number;
    writtenOff: number;
    penalties: number;
    released: Amount;
    releasedThenSettled: Amount;
    principalWrittenOff: Amount;
    /** Released on jobs still Funded, InProgress or Delivered. */
    outstanding: Amount;
  };
  settledVolume: Amount;
  vault: { escrowed: Amount; outstanding: Amount; lifetimeWrittenOff: Amount; acceptingJobs: boolean };
};

/** The transaction that first counted a wallet (spec 19, A7). */
export type QualifyingEvent = "JobCreated" | "JobPosted" | "JobFunded" | "JobClaimed" | "AdvanceRequested" | "AdvanceReleased";

/**
 * GET /api/gate: distinct wallets JobVault itself proved to hold an Agent ID, by a successful
 * transaction they sent directly to JobVault inside the window. `firstTx` is the wallet's first
 * counted transaction (From is the wallet, To is JobVault), so a row can be checked on the explorer
 * alone. `agentIdHash` is the Agent ID JobVault checked then; `agentId` is the handle now, for reading.
 */
export type GateHolder = {
  address: string;
  agentId: string | null;
  agentIdHash: string | null;
  qualifiedBy: QualifyingEvent;
  firstInteraction: string | null;
  transactions: number;
  url: string | null;
  /** Team wallets are flagged, never dropped: the count is the same either way. */
  team: "team member" | null;
  firstTx: string;
  firstTxUrl: string | null;
  firstBlock: number;
  firstTxContract: "JobVault";
};
export type GateInfo = Meta & {
  chainId: number;
  count: number;
  target: number;
  reached: boolean;
  window: { start: string | null; end: string | null };
  contracts: string[];
  contractLinks: { name: string; address: string; url: string | null }[];
  cumulativeByDay: { date: string; count: number }[];
  holders: GateHolder[];
  /** Counted wallets that are not flagged as team. */
  outsideTeam: number;
  /** Wallets that sent a successful transaction to JobVault in the window but made no qualifying call. */
  sendersNotCounted: number;
  /** Successful transactions in the window that reached JobVault through another contract. */
  indirectCalls: number;
  method: string;
};

/** One step of an operator's rate: the starting rate, then every change and what caused it. */
export type RatePoint = {
  rateBps: number;
  /** Absent on the starting rate. */
  changePoints?: number;
  at: string | null;
  reason: string;
  tx: string | null;
  txUrl: string | null;
  jobId: string | null;
};
/** An early release made to this Agent ID as an operator. */
export type EarlyRelease = {
  jobId: string;
  askNo: number;
  amount: Amount;
  price: Amount;
  cap: Amount | null;
  rateBps: number;
  customer: Party;
  status: AdvanceStatus;
  at: string | null;
  tx: string;
  txUrl: string | null;
};

type CreditBase = Meta & { address: string; url: string | null; jobsAsOperator: Job[]; jobsAsCustomer: Job[] };
type CreditRecord = {
  agentIdHash: string;
  rateBps: number;
  limit: Amount;
  headroom: Amount;
  outstanding: Amount;
  lostPrincipal: Amount;
  creditedRepayments: number;
  creditedFromCustomers: number;
  repayments: number;
  settledJobs: number;
  writeOffs: number;
  penalties: number;
  writeOffsAsCustomer: number;
  asCustomer: CustomerRecord;
  rateHistory: RatePoint[];
  earlyReleases: EarlyRelease[];
};
/**
 * GET /api/credit/:address. Without an Agent ID only the jobs and a `note` come back. The record
 * fields read as possibly undefined until `hasAgentId` is checked, then as present.
 */
export type Credit =
  | (CreditBase & { hasAgentId: false; agentId: null; note: string } & { [K in keyof CreditRecord]?: undefined })
  | (CreditBase & { hasAgentId: true; agentId: string | null; note?: undefined } & CreditRecord);

/** Why a quote allows no ask. */
export type QuoteBlock = "no_agent_id" | "customer_no_agent_id" | "same_agent_id" | "paused" | "price_out_of_range" | "no_headroom" | "too_small";

/**
 * GET /api/quote: the most a customer could release early on a job this operator has not made yet,
 * min(price × rate, headroom, budget), on live state. An estimate: the cap is checked again when the
 * operator asks and when the customer releases, and the customer decides whether to release anything.
 */
export type Quote = Meta & {
  operator: Party;
  customer: Party | null;
  price: Amount;
  budget: Amount;
  rateBps: number;
  steps: { rate: Amount; headroom: Amount; budget: Amount };
  limitedBy: LimitedBy;
  cap: Amount;
  blocked: null | { code: QuoteBlock; message: string };
  ifReleasedInFull: { releasedEarly: Amount; atSettlement: Amount };
  ifWalkAway: WalkAway;
};

/** GET /api/rules: the limits JobVault enforces, the formulas, and what the Safe can and cannot do. */
export type Rules = Meta & {
  jobVault: {
    address: string;
    url: string | null;
    paused: boolean;
    admin: string;
    pendingAdmin: string | null;
    pendingAdminAcceptableAt: string | null;
    escrowed: Amount;
    outstanding: Amount;
    lifetimeWrittenOff: Amount;
    jobPrice: { min: Amount; max: Amount; hardCeiling: Amount };
    deadlineDelaySeconds: { min: number; max: number };
    reviewPeriodSeconds: number;
    adminTransferDelaySeconds: number;
    maxActiveClaims: number;
  };
  perId: {
    starterLimit: Amount;
    limitStep: Amount;
    maxLimit: Amount;
    minAdvance: Amount;
    minCreditPrincipal: Amount;
    pairCreditCap: number;
    maxCreditsGranted: number;
    startingRateBps: number;
    stepBps: number;
    penaltyBps: number;
    floorBps: number;
    capBps: number;
  };
  negotiation: { maxAsks: number; minReleaseBps: number; minAdvance: Amount; releasesPerJob: number };
  formulas: { rate: string; limit: string; headroom: string; cap: string; release: string; credit: string; penalty: string };
  safe: { address: string; url: string | null; powers: { function: string; limit: string }[]; cannot: string[] };
  /** Who signs each exit (spec 19, A12). */
  signers: { release: string; accept: string; finalize: string; disputeRuling: string; refund: string; cancel: string; cancelPosted: string };
  /** "Floatline charges no protocol fee; each user pays BSC network gas." */
  fees: string;
  token: { symbol: string; address: string; decimals: number };
  registry: string;
};

export type Dataset = { id: string; title: string; description: string; priceUSDT: string; payTo: string };
export type Catalog = {
  chainId: number;
  token: { symbol: string; address: string; decimals: number };
  payTo: string;
  minConfirmations: number;
  howToBuy: string;
  datasets: Dataset[];
};

export type Problem = "not_deployed" | "index_unavailable" | "unreachable" | "not_found" | "bad_request" | "error";

export type Loaded<T> =
  | { state: "loading" }
  | { state: "ok"; data: T }
  | { state: "problem"; problem: Problem; message: string };

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<Loaded<T>> {
  if (!API_URL) return { state: "problem", problem: "not_deployed", message: "" };
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { signal, headers: { accept: "application/json" } });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    return { state: "problem", problem: "unreachable", message: "" };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok && body && typeof body === "object") return { state: "ok", data: body as T };
  const err = (body as { error?: string; message?: string } | null) || {};
  const message = typeof err.message === "string" ? err.message : "";
  if (res.status === 503 && err.error === "not_deployed") return { state: "problem", problem: "not_deployed", message };
  if (res.status === 503) return { state: "problem", problem: "index_unavailable", message };
  if (res.status === 404) return { state: "problem", problem: "not_found", message };
  if (res.status === 400) return { state: "problem", problem: "bad_request", message };
  return { state: "problem", problem: "error", message };
}

// Reads are shared: several parts of one page asking for the same path within a few seconds get the
// same request (the home page has several readers of /api/stats and /api/rules), so a page never floods the API.
const shared = new Map<string, { at: number; p: Promise<Loaded<unknown>> }>();
function readShared<T>(path: string, maxAgeMs = 3000): Promise<Loaded<T>> {
  const now = Date.now();
  const hit = shared.get(path);
  if (hit && now - hit.at < maxAgeMs) return hit.p as Promise<Loaded<T>>;
  const p = getJson<T>(path);
  shared.set(path, { at: now, p });
  return p;
}

// One read per path, and again every `everyMs` when set (live numbers on the home page). `path` null
// means "nothing to ask yet" (no address typed, no job ID). A refresh that fails keeps the last good
// answer on screen rather than blanking it.
export function useApi<T>(path: string | null, everyMs?: number): Loaded<T> | null {
  const [got, setGot] = useState<{ path: string; value: Loaded<T> } | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    const load = () =>
      readShared<T>(path)
        .then((value) => {
          if (!live) return;
          setGot((prev) => (prev && prev.path === path && prev.value.state === "ok" && value.state !== "ok" ? prev : { path, value }));
        })
        .catch(() => {});
    load();
    const timer = everyMs ? setInterval(load, everyMs) : undefined;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [path, everyMs]);
  if (!path) return null;
  return got && got.path === path ? got.value : { state: "loading" };
}

// The clock, ticking every `everyMs`, for "12s ago" labels. Starts at 0 on the server and on the first
// client paint so the static HTML and the first render agree; the first tick sets the real time.
export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, everyMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [everyMs]);
  return now;
}

/** "12s ago", "4m ago", "3h ago", "2d ago"; a date past a week; "" before the clock has started. */
export function ago(iso: string | null | undefined, now: number): string {
  if (!iso || !now) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;

/**
 * A published file (terms, delivery or a negotiation note), fetched and hashed here in the browser.
 * `matches` says whether its keccak256 is the hash the chain carries, so a reader never has to trust
 * the server for what it shows.
 */
export type CheckedDoc = { state: "loading" } | { state: "missing" } | { state: "error" } | { state: "ok"; text: string; size: number; matches: boolean; got: string };
export function useDocument(hash: string | null | undefined): CheckedDoc | null {
  const [got, setGot] = useState<{ hash: string; value: CheckedDoc } | null>(null);
  useEffect(() => {
    if (!hash || !API_URL) return;
    const ctl = new AbortController();
    fetch(`${API_URL}/api/documents/${hash}`, { signal: ctl.signal })
      .then(async (res) => {
        if (res.status === 404) return setGot({ hash, value: { state: "missing" } });
        if (!res.ok) return setGot({ hash, value: { state: "error" } });
        const bytes = new Uint8Array(await res.arrayBuffer());
        const sum = hex(keccak_256(bytes));
        setGot({ hash, value: { state: "ok", text: new TextDecoder().decode(bytes), size: bytes.length, matches: sum === hash.toLowerCase(), got: sum } });
      })
      .catch((e) => {
        if ((e as Error).name !== "AbortError") setGot({ hash, value: { state: "error" } });
      });
    return () => ctl.abort();
  }, [hash]);
  if (!hash) return null;
  return got && got.hash === hash ? got.value : { state: "loading" };
}

/** 0x3fa2…91c0: an address or hash shortened to its first 6 and last 4 characters. */
export function short(hex: string | null | undefined, head = 6, tail = 4): string {
  if (!hex) return "";
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export type Health = {
  ok: boolean;
  chainId: number;
  contractsDeployed: boolean;
  merchantConfigured: boolean;
  datasets: number;
  /** null when JobVault is not deployed. */
  index: { indexedThrough: number | null; lastSyncAt: number | null; indexError: string | null } | null;
};

/** The network the API reads, named as it is: never claims mainnet when it is a local chain. */
export const NETWORK: Record<number, string> = { 56: "BSC mainnet", 97: "BSC testnet", 31337: "Local devnet" };
export const networkName = (chainId: number | undefined) => (chainId ? NETWORK[chainId] || `Chain ${chainId}` : "");

export const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
export const isJobId = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s);

// The ID or address of a detail page: from ?id= / ?address= (links inside the site, any static host),
// or from the path (/job/0x…, /credit/0x…, where the host rewrites it to this page).
export function readSubject(param: "id" | "address", segment: "job" | "credit"): string {
  if (typeof window === "undefined") return "";
  const q = new URLSearchParams(window.location.search).get(param);
  if (q) return q.trim();
  const m = window.location.pathname.match(new RegExp(`/${segment}/(0x[0-9a-fA-F]+)/?$`));
  return m ? m[1] : "";
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
}

export const pct = (bps: number | null | undefined) => (typeof bps === "number" ? `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%` : "");

// An amount worked out from two the API gave (released early + net), in the API's own shape.
export function amountFromWei(wei: bigint): Amount {
  const unit = 10n ** 18n;
  const cents = (wei + unit / 200n) / (unit / 100n);
  const frac = (wei % unit).toString().padStart(18, "0").replace(/0+$/, "");
  return {
    usdt: `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`,
    exact: frac ? `${wei / unit}.${frac}` : `${wei / unit}`,
    wei: wei.toString(),
  };
}

export function sumAmounts(...list: (Amount | null | undefined)[]): Amount {
  let total = 0n;
  for (const a of list) {
    try {
      if (a) total += BigInt(a.wei);
    } catch {
      /* an amount the API did not give is left out */
    }
  }
  return amountFromWei(total);
}

// Share of `whole` that `part` is, 0 to 1, for the bars.
export function share(part: Amount | null | undefined, whole: Amount | null | undefined): number {
  const w = Number(whole?.exact ?? 0);
  return w > 0 ? Math.max(0, Math.min(1, Number(part?.exact ?? 0) / w)) : 0;
}

export function whenParts(iso: string | null | undefined): { day: string; time: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return {
    day: d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }),
    time: d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC",
  };
}
