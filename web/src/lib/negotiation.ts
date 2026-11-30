// Words for the early-payment negotiation: status labels (spec 19, A8), what bound the cap, why no ask
// or release is possible (A5), note checks, move titles and system lines. Pure functions and tables,
// no React and no fetching, so any component (or a test) can use them. Types come from lib/api.ts.

import type {
  AdvanceStatus,
  Amount,
  AskBlocker,
  IdleClaimRefund,
  LimitedBy,
  NoteMismatch,
  NoteStatus,
  RefundReason,
  ReleaseBlocker,
  ThreadEntry,
  ThreadMove,
  ThreadSystem,
  WalkAway,
} from "./api";

/** The same hues as StatusTone in components/ds/status.tsx, so a chip can take these directly. */
export type NegotiationTone = "open" | "funded" | "working" | "delivered" | "good" | "danger" | "ended";

/** Every display status, in A8's order of precedence (first match wins). Declined and Withdrawn share one slot: the last move decides. */
export const ADVANCE_STATUSES: readonly AdvanceStatus[] = ["WrittenOff", "Settled", "Released", "NoRelease", "Lapsed", "Asked", "Declined", "Withdrawn", "None"];

/** The word, tone and one-line meaning of each early-payment status. */
export const ADVANCE_STATUS: Record<AdvanceStatus, { word: string; tone: NegotiationTone; meaning: string }> = {
  None: { word: "No ask", tone: "open", meaning: "Nobody has asked for an early payment on this job." },
  Asked: { word: "Asked", tone: "working", meaning: "The operator asked for part of the price early. The customer can release it or decline." },
  Declined: { word: "Declined", tone: "ended", meaning: "The customer declined the last ask. Nothing was released." },
  Withdrawn: {
    word: "Withdrawn",
    tone: "ended",
    meaning: "The operator withdrew its last ask. Nothing was released, and the withdrawn ask still counts toward the 3 a job allows.",
  },
  Released: { word: "Released early", tone: "funded", meaning: "The customer released part of the price early. The rest stays in escrow until the job ends." },
  Settled: { word: "Settled", tone: "good", meaning: "Part of the price was released early, and the job settled. The operator got the rest at settlement." },
  WrittenOff: {
    word: "Written off",
    tone: "danger",
    meaning: "Part of the price was released early, then the job was refunded. The released amount is written off against the operator's Agent ID.",
  },
  Lapsed: {
    word: "Lapsed",
    tone: "ended",
    meaning: "An ask is still open, but nothing can be released on it: the work was delivered or the deadline passed.",
  },
  NoRelease: { word: "No release", tone: "ended", meaning: "The job ended after an ask, and nothing was released early." },
};

/** [word, tone] for a status, the same shape as jobState in components/ds/status.tsx. Unknown values pass through. */
export function advanceStatusState(status: string): [string, NegotiationTone] {
  const s = ADVANCE_STATUS[status as AdvanceStatus];
  return s ? [s.word, s.tone] : [status, "ended"];
}

/** What set the cap: `tag` for a marker ("bound by rate"), `term` for the line that works it out. */
export const LIMITED_BY: Record<LimitedBy, { tag: string; term: string }> = {
  rate: { tag: "bound by rate", term: "the price × the operator's rate" },
  headroom: { tag: "bound by headroom", term: "what is left of the operator's limit" },
  budget: { tag: "bound by budget", term: "the customer's budget for this job" },
};

export function limitedByTag(l: LimitedBy | null | undefined): string {
  return l ? LIMITED_BY[l].tag : "";
}

/** Short words for why no ask is possible (spec 19, A5). The API also sends a full sentence, askBlockedBecause. */
export const ASK_BLOCKER: Record<AskBlocker, string> = {
  0: "An ask is possible now",
  1: "No such job on chain",
  2: "The job is not Funded or In progress",
  3: "The deadline has passed",
  4: "Already released: one release per job",
  5: "All 3 asks used",
  6: "JobVault is paused",
  7: "The cap is under the smallest ask",
};

/**
 * Why a job was refunded, in words: `label` for a fact or a chip ("Idle claim"), `phrase` to follow
 * "refunded" in a line ("refunded for an idle claim"), `by` for who signed it, and `line(op, cust)` as
 * one sentence. Spec 19, A15 for the idle claim.
 */
export const REFUND_REASON: Record<RefundReason, { label: string; phrase: string; by: string; line: (op: string, cust: string) => string }> = {
  operator: { label: "The operator refunded", phrase: "by the operator", by: "the operator", line: (op) => `${op} refunded the job itself.` },
  idleClaim: {
    label: "Idle claim",
    phrase: "for an idle claim",
    by: "the customer",
    line: (op, cust) => `${cust} refunded an idle claim: ${op} claimed the posted job and had not started work an hour later, with nothing released.`,
  },
  timeout: {
    label: "Deadline passed",
    phrase: "after the deadline",
    by: "the customer or the team's Safe",
    line: () => "The deadline passed with the work not delivered, so the job could only be refunded.",
  },
  ruling: { label: "The Safe's ruling", phrase: "on the Safe's ruling", by: "the team's Safe", line: () => "After a dispute, the team's Safe ruled to refund the rest of the escrow." },
};

/** The reason as a phrase that follows "refunded", or "" when the index could not tell. */
export const refundTag = (r: RefundReason | null | undefined): string => (r ? (REFUND_REASON[r]?.phrase ?? "") : "");
/** The reason as one sentence, or "" when the index could not tell. */
export const refundLine = (r: RefundReason | null | undefined, op: string, cust: string): string => (r && REFUND_REASON[r] ? REFUND_REASON[r].line(op, cust) : "");

/** Short words for why no release is possible. The API also sends a full sentence, releaseBlockedBecause. */
export const RELEASE_BLOCKER: Record<ReleaseBlocker, string> = {
  0: "A release is possible now",
  1: "No such job on chain",
  2: "The job is not Funded or In progress",
  3: "The deadline has passed",
  4: "Already released: one release per job",
  6: "JobVault is paused",
  8: "No ask is open",
  9: "The cap fell under this ask's smallest release",
};

export const askBlockerWord = (code: number | null | undefined): string => (code == null ? "" : (ASK_BLOCKER[code as AskBlocker] ?? `Blocked (code ${code})`));
export const releaseBlockerWord = (code: number | null | undefined): string =>
  code == null ? "" : (RELEASE_BLOCKER[code as ReleaseBlocker] ?? `Blocked (code ${code})`);

/** What the API's check of a note found (spec section 9). */
export const NOTE_STATUS: Record<NoteStatus, string> = {
  none: "no note",
  not_published: "note not published",
  mismatch: "does not match this move",
  verified: "note matches its hash",
};
/** When the browser re-hashes the published bytes and they differ from the hash on chain: the text stays hidden. */
export const NOTE_HASH_MISMATCH = "does not match its hash, hidden";

export const NOTE_MISMATCH: Record<NoteMismatch, string> = {
  format: "not a note file",
  jobId: "job ID",
  move: "move",
  askNo: "ask number",
  amountUSDT: "amount",
  suggestedUSDT: "suggested amount",
};

export const isMove = (e: ThreadEntry): e is ThreadMove => e.type === "move";
export const isSystem = (e: ThreadEntry): e is ThreadSystem => e.type === "system";

/**
 * A move's title for the thread, longer than the API's `label` chip: "Ask #2 · accepted the
 * suggestion", "Declined · suggested 1.20", "Released part".
 */
export function moveTitle(m: ThreadMove): string {
  if (m.kind === "ask") {
    const n = `Ask #${m.askNo}`;
    if (m.outcome === "replaced") return `${n} · replaced`;
    if (m.outcome === "lapsed") return `${n} · lapsed`;
    if (m.outcome === "withdrawn") return `${n} · withdrawn`;
    return m.acceptsSuggestion ? `${n} · accepted the suggestion` : n;
  }
  if (m.kind === "withdraw") return `Ask #${m.askNo} withdrawn`;
  if (m.kind === "decline") return m.suggested ? `Declined · suggested ${m.suggested.usdt}` : "Declined";
  return m.part ? "Released part" : "Released all";
}

/** A system line: a short lowercase word ("work started") and, where money moved, what moved. */
export function systemLine(e: ThreadSystem): { word: string; detail: string | null } {
  switch (e.kind) {
    case "funded":
      return { word: "funded", detail: `${e.amount.usdt} into escrow` };
    case "started":
      return { word: "work started", detail: null };
    case "delivered":
      return { word: "work delivered", detail: null };
    case "disputed":
      return { word: "delivery disputed", detail: null };
    case "ruling":
      return e.refunded
        ? { word: "Safe ruled: refund", detail: "the rest of the escrow goes back to the customer" }
        : { word: "Safe ruled: settle", detail: "the rest of the escrow goes to the operator, with no credit" };
    case "settled": {
      const early = isZero(e.releasedEarly) ? "" : `, after ${e.releasedEarly.usdt} released early`;
      return { word: "settled", detail: `${e.operatorNet.usdt} to the operator${early}` };
    }
    case "refunded": {
      const why = refundTag(e.reason);
      return { word: "refunded", detail: `${e.customerAmount.usdt} back to the customer${why ? `, ${why}` : ""}` };
    }
    case "writtenOff":
      return {
        word: "written off",
        detail: `${e.amount.usdt} written off against the operator's Agent ID${e.penalty ? "; the operator's rate falls" : ""}`,
      };
  }
}

/** The customer is warned when releasing with under this many hours left before the deadline (spec section 9). */
export const RELEASE_WARN_HOURS = 12;

/** True when the deadline is less than 12 hours away and not yet passed. `now` is milliseconds; 0 means "not known yet". */
export function releaseNearDeadline(deadline: string | null | undefined, now: number): boolean {
  if (!deadline || !now) return false;
  const left = new Date(deadline).getTime() - now;
  return Number.isFinite(left) && left > 0 && left < RELEASE_WARN_HOURS * 3600 * 1000;
}

/** Which JobVault rule gives a claimed posted job's customer the earliest refund (spec 19, A15). */
export type EarliestRefundRule = "idleClaim" | "deadline";

/**
 * When the customer of a claimed posted job that has not started can first refund it, from the API's
 * idleClaimRefund and the job's deadline. JobVault allows the refund from the earlier of claimedAt +
 * CLAIM_START_GRACE (the idle-claim rule) and the deadline (the timeout refund, open even if work has
 * started), so a claim made less than an hour before the deadline is refundable from the deadline.
 * `rule` is "deadline" then, and at an exact tie (`tie`: the claim was exactly `grace` seconds
 * before the deadline), where the idle-claim rule gives no earlier refund. The deadline check here
 * also covers an API that predates `rule`. `grace` is JobVault's CLAIM_START_GRACE (1 hour). Null
 * when the idle-claim refund is closed (work started, or something was released) or gone (past the
 * deadline).
 */
export function earliestRefund(
  idle: IdleClaimRefund | null | undefined,
  job: { deadline: string; claimedAt: string | null },
  grace = 3600,
): { at: string; rule: EarliestRefundRule; now: boolean; tie: boolean } | null {
  if (!idle?.possibleFrom) return null;
  const from = Date.parse(idle.possibleFrom);
  const end = Date.parse(job.deadline);
  const claimed = job.claimedAt ? Date.parse(job.claimedAt) : NaN;
  // when the hour after the claim ends; an API without `rule` gave it as possibleFrom
  const hourEnds = Number.isFinite(claimed) ? claimed + grace * 1000 : idle.rule ? NaN : from;
  if (idle.rule === "deadline" || (Number.isFinite(end) && from >= end)) return { at: job.deadline, rule: "deadline", now: false, tie: hourEnds === end };
  return { at: idle.possibleFrom, rule: "idleClaim", now: idle.possibleNow, tie: false };
}

/**
 * The walk-away line: what each side ends with if the operator stops now. Names are what the page
 * shows for each party (a handle the chain returned, or a short address). `idle` is the customer's
 * earliest refund on a claimed posted job that has not started (spec 19, A15; see earliestRefund):
 * `at` is when it opens, already formatted, `now` whether it is open by the chain's clock, and `rule`
 * whether the idle-claim hour or the deadline gives it. Without it the deadline is the way back.
 */
export function walkAwaySentence(
  operator: string,
  customer: string,
  w: WalkAway | null | undefined,
  idle?: { at: string; now: boolean; rule?: EarliestRefundRule; tie?: boolean } | null,
): string | null {
  if (!w) return null;
  if (isZero(w.keptByOperator)) {
    const when = idle?.now
      ? "now, by refunding the idle claim"
      : idle?.rule === "deadline"
        ? `from ${idle.at}, the deadline, ${idle.tie ? "when the idle-claim hour also ends" : "which comes before the idle-claim hour ends"}`
        : idle
          ? `from ${idle.at} if work has not started, otherwise after the deadline`
          : "after the deadline";
    return `If ${operator} walks away now, ${customer} can get back all ${w.customerRecovers.usdt} ${when}. Nothing has been released early.`;
  }
  return (
    `If ${operator} walks away now, ${customer} can get back ${w.customerRecovers.usdt} after the deadline. ` +
    `The ${w.keptByOperator.usdt} already released stays with ${operator} and is written off against its Agent ID. Nobody reimburses ${customer}.`
  );
}

/**
 * The escrow bar's parts as shares of the price, 0 to 1: released early, the open ask (drawn hatched
 * inside what is still in escrow), what is still in escrow, and where the cap marker sits.
 */
export function escrowShares(
  price: Amount,
  parts: { released: Amount; openAsk: Amount; inEscrow: Amount; cap?: Amount | null },
): { released: number; openAsk: number; inEscrow: number; cap: number | null } {
  const whole = Number(price.exact);
  const of = (a: Amount | null | undefined) => (whole > 0 && a ? Math.max(0, Math.min(1, Number(a.exact) / whole)) : 0);
  return { released: of(parts.released), openAsk: of(parts.openAsk), inEscrow: of(parts.inEscrow), cap: parts.cap ? of(parts.cap) : null };
}

function isZero(a: Amount): boolean {
  try {
    return BigInt(a.wei) === 0n;
  } catch {
    return Number(a.exact) === 0;
  }
}
