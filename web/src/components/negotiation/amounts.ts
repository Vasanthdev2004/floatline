// Small pure helpers for the Early payment panel: amounts that never round across a threshold
// (spec 19, A10), the cap worked out in steps, and the parts of the escrow bar. No React here.

import { amountFromWei, short, type Amount, type AskMove, type JobDetail, type LimitedBy, type Party, type ReleaseMove, type ThreadMove } from "@/lib/api";

export const weiOf = (a: Amount | null | undefined): bigint => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};
export const isZero = (a: Amount | null | undefined) => weiOf(a) === 0n;
const CENT = 10n ** 16n;

/**
 * An amount as the panel prints it: two decimals when that is the whole amount, otherwise the exact
 * figure. So 0.999 is never shown as 1.00, and a minimum release of 0.375 is never shown as 0.38.
 */
export function shown(a: Amount | null | undefined): string {
  if (!a) return "";
  return weiOf(a) % CENT === 0n ? a.usdt : a.exact;
}

/** The name the page uses for a party: the handle the chain returned, or a short address. */
export const nameOf = (p: Party | null | undefined, fallback = "the other party") => (p ? p.agentId || short(p.address) : fallback);

export const movesOf = (job: JobDetail): ThreadMove[] => job.negotiation.thread.filter((e): e is ThreadMove => e.type === "move");
export const releaseOf = (job: JobDetail) => movesOf(job).find((m): m is ReleaseMove => m.kind === "release") ?? null;
export const lastAskOf = (job: JobDetail) => [...movesOf(job)].reverse().find((m): m is AskMove => m.kind === "ask") ?? null;

/** Still in JobVault and not ended: the escrow can still move. */
export const LIVE = new Set(["Posted", "Funded", "InProgress", "Delivered"]);
/** The two statuses in which an ask or a release can happen. */
export const ASKING = new Set(["Funded", "InProgress"]);

/* ------------------------------------------------------------------ the cap, in steps */

/**
 * How the cap was worked out: min(price × rate, what is left of the operator's limit, the job's
 * budget).
 *   now        JobVault.releasable, read live for this job
 *   release    the cap the release carried, measured before the money moved (A6)
 *   ask        the cap the latest ask carried
 *   if-funded  a job not funded yet: the same formula on the operator's record as it stands now
 * For `release` and `ask` the limit left at that moment is not stored: it equals the cap when it was
 * the term that bound, and is at least the cap otherwise (`headroomAtLeast`).
 */
export type CapWork = {
  when: "now" | "release" | "ask" | "if-funded";
  askNo: number | null;
  rateBps: number;
  byRate: Amount;
  headroom: Amount;
  headroomAtLeast: boolean;
  budget: Amount;
  cap: Amount;
  limitedBy: LimitedBy | null;
  /** limit − released on open jobs − lost, when the record's numbers add up to the headroom used. */
  sub: { limit: Amount; open: Amount; lost: Amount } | null;
};

const byRateOf = (price: Amount, rateBps: number) => (weiOf(price) * BigInt(rateBps)) / 10_000n;

/** The term that set min(byRate, headroom, budget), in the API's order for a tie: budget, headroom, rate. */
function boundBy(cap: bigint, byRate: bigint, headroom: bigint, budget: bigint): LimitedBy | null {
  if (cap === budget) return "budget";
  if (cap === headroom) return "headroom";
  if (cap === byRate) return "rate";
  return null;
}

function subOf(job: JobDetail, headroom: Amount): CapWork["sub"] {
  const r = job.records.operator;
  if (!r) return null;
  const left = weiOf(r.limit) - weiOf(r.outstanding) - weiOf(r.lostPrincipal);
  return (left < 0n ? 0n : left) === weiOf(headroom) ? { limit: r.limit, open: r.outstanding, lost: r.lostPrincipal } : null;
}

function fromMove(job: JobDetail, when: "release" | "ask", m: AskMove | ReleaseMove): CapWork | null {
  if (!m.cap || typeof m.rateBps !== "number") return null;
  const cap = weiOf(m.cap);
  const budget = weiOf(job.budget);
  const byRate = byRateOf(job.price, m.rateBps);
  // The rate term and the budget are known exactly. When neither equals the cap, the limit left
  // then is what set it, and it equalled the cap.
  const limitedBy: LimitedBy | null = cap > byRate || cap > budget ? null : cap === budget ? "budget" : cap === byRate ? "rate" : "headroom";
  return {
    when,
    askNo: m.askNo,
    rateBps: m.rateBps,
    byRate: amountFromWei(byRate),
    headroom: m.cap,
    headroomAtLeast: limitedBy !== "headroom",
    budget: job.budget,
    cap: m.cap,
    limitedBy,
    sub: null,
  };
}

export function capWorkOf(job: JobDetail): CapWork | null {
  if (!job.operator) return null;
  const n = job.negotiation;
  const r = n.releasableNow;
  const release = releaseOf(job);
  if (release) return fromMove(job, "release", release);
  // askBlocker 1 or 2: the job is unknown or not Funded/InProgress, and every amount is 0.
  if (r && r.askBlocker !== 1 && r.askBlocker !== 2) {
    return {
      when: "now",
      askNo: null,
      rateBps: r.rateBps,
      byRate: r.byRate,
      headroom: r.headroom,
      headroomAtLeast: false,
      budget: r.budget,
      cap: r.cap,
      limitedBy: r.limitedBy,
      sub: subOf(job, r.headroom),
    };
  }
  const ask = lastAskOf(job);
  if (ask) return fromMove(job, "ask", ask);
  const rec = job.records.operator;
  if (job.status === "Created" && rec) {
    const byRate = byRateOf(job.price, rec.rateBps);
    const headroom = weiOf(rec.headroom);
    const budget = weiOf(job.budget);
    let cap = byRate;
    if (headroom < cap) cap = headroom;
    if (budget < cap) cap = budget;
    return {
      when: "if-funded",
      askNo: null,
      rateBps: rec.rateBps,
      byRate: amountFromWei(byRate),
      headroom: rec.headroom,
      headroomAtLeast: false,
      budget: job.budget,
      cap: amountFromWei(cap),
      limitedBy: boundBy(cap, byRate, headroom, budget),
      sub: subOf(job, rec.headroom),
    };
  }
  return null;
}

/** "now", "at the release", "at ask #2", "if funded now": when the cap was measured. */
export function capWhen(w: CapWork): string {
  if (w.when === "now") return "now";
  if (w.when === "release") return "at the release";
  if (w.when === "ask") return `at ask #${w.askNo}`;
  return "if funded now";
}

/** Share of the price, 0 to 1, from wei, so no float ever rounds a part past its neighbour. */
export function shareOf(part: Amount | null | undefined, whole: Amount | null | undefined): number {
  const w = weiOf(whole);
  if (w <= 0n) return 0;
  const p = weiOf(part);
  const s = Number((p * 1_000_000n) / w) / 1_000_000;
  return Math.max(0, Math.min(1, s));
}
