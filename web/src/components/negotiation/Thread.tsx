"use client";

import type { ReactNode } from "react";
import { pct, useDocument, whenParts, type JobDetail, type Note, type ThreadEntry, type ThreadMove, type ThreadSystem } from "@/lib/api";
import { NOTE_MISMATCH, refundTag } from "@/lib/negotiation";
import { Hash, Money } from "@/components/ds";
import { cn } from "@/lib/utils";
import { ASKING as ASKABLE, isZero, movesOf, nameOf, shown } from "./amounts";

// The negotiation as a conversation: the operator's moves on the left, the customer's on the right,
// each with its move chip, the amount, the cap and rate JobVault measured at that moment (never on a
// decline: a decline carries none, A6), the note only when its bytes hash to the hash on chain, the
// time and the transaction. System lines mark the claim, funding, start, delivery and the ending.

/** "30 Nov, 14:02". */
function stamp(iso?: string | null): string {
  const p = whenParts(iso);
  return p ? `${p.day.replace(/ \d{4}$/, "")}, ${p.time.replace(" UTC", "")}` : "";
}

type ClaimLine = { type: "claimed"; at: string | null; block: number; logIndex: number; tx: string; txUrl: string | null };
type Entry = ThreadEntry | ClaimLine;

/** The API's thread, plus a line for a posted job's claim (which the thread does not carry), in chain order. */
function entriesOf(job: JobDetail): Entry[] {
  const out: Entry[] = [...job.negotiation.thread];
  const claim = job.timeline.find((e) => e.event === "JobClaimed");
  if (claim) {
    // a posted job's escrow was locked when it was posted; its JobFunded comes in the claim transaction
    const i = out.findIndex((e) => e.type === "system" && e.kind === "funded" && e.tx === claim.tx);
    if (i >= 0) out.splice(i, 1);
    out.push({ type: "claimed", at: claim.at, block: claim.block, logIndex: claim.logIndex, tx: claim.tx, txUrl: claim.txUrl });
  }
  return out.sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
}

/* ------------------------------------------------------------------ system lines */

function systemWords(e: ThreadSystem | ClaimLine, op: string, cust: string): string {
  if (e.type === "claimed") return `claimed by ${op}`;
  switch (e.kind) {
    case "funded":
      return `funded · ${shown(e.amount)} into escrow`;
    case "started":
      return "work started";
    case "delivered":
      return "work delivered";
    case "disputed":
      return `${cust} disputed the delivery`;
    case "ruling":
      return e.refunded ? "Safe ruled: refund the rest of the escrow" : "Safe ruled: settle, with no credit";
    case "settled":
      return isZero(e.releasedEarly) ? `settled · ${shown(e.operatorNet)} to ${op}` : `settled · ${shown(e.operatorNet)} to ${op}, after ${shown(e.releasedEarly)} early`;
    case "refunded": {
      const why = refundTag(e.reason);
      return `refunded · ${shown(e.customerAmount)} back to ${cust}${why ? ` · ${why}` : ""}`;
    }
    case "writtenOff":
      return `written off · ${shown(e.amount)} against ${op}'s Agent ID${e.penalty ? ", rate cut" : ""}`;
  }
}

function SystemLine({ e, op, cust }: { e: ThreadSystem | ClaimLine; op: string; cust: string }) {
  const danger = e.type === "system" && (e.kind === "writtenOff" || e.kind === "disputed");
  return (
    <li className="flex items-center justify-center gap-2.5 self-stretch text-center">
      <span aria-hidden className="h-px w-6 shrink-0 bg-line-strong sm:w-9" />
      <span className={cn("t-mono text-[12px] leading-5", danger ? "text-danger" : "text-faint")}>
        {systemWords(e, op, cust)}
        <span className="text-faint"> · {stamp(e.at)}</span>
      </span>
      {e.txUrl ? (
        <a href={e.txUrl} target="_blank" rel="noreferrer" className="t-mono text-[12px] text-faint underline decoration-line-strong underline-offset-[3px] hover:text-ink">
          tx
        </a>
      ) : null}
      <span aria-hidden className="h-px w-6 shrink-0 bg-line-strong sm:w-9" />
    </li>
  );
}

/* ------------------------------------------------------------------ the note, hash-checked here */

/**
 * The note's text is shown only when the bytes the browser fetched hash to the hash on chain and
 * parse as a note. Otherwise its status is said, and the text is never guessed.
 */
function useNote(note: Note): { text: string | null; foot: ReactNode } {
  const wanted = note.status === "verified" || note.status === "mismatch";
  const notFile = note.status === "mismatch" && !!note.mismatches?.includes("format");
  const doc = useDocument(wanted && !notFile ? note.hash : null);
  if (note.status === "none") return { text: null, foot: "no note" };
  if (note.status === "not_published") return { text: null, foot: "note not published" };
  if (notFile) return { text: null, foot: "does not match, hidden" };
  if (!doc || doc.state === "loading") return { text: null, foot: "checking the note…" };
  if (doc.state === "missing") return { text: null, foot: "note not published" };
  if (doc.state === "error") return { text: null, foot: "note could not be loaded" };
  if (!doc.matches) return { text: null, foot: <span className="text-danger">does not match, hidden</span> };
  let text: string | null = null;
  try {
    const parsed = JSON.parse(doc.text) as { text?: unknown };
    text = typeof parsed.text === "string" ? parsed.text : null;
  } catch {
    text = null;
  }
  if (text === null) return { text: null, foot: "does not match, hidden" };
  if (note.status === "mismatch") {
    const what = (note.mismatches ?? []).map((m) => NOTE_MISMATCH[m]).filter(Boolean);
    return { text, foot: <span className="text-danger">does not match this move{what.length ? ` (${what.join(", ")})` : ""}</span> };
  }
  return { text, foot: <span className="text-good">note matches its hash</span> };
}

/* ------------------------------------------------------------------ one move */

const CHIP = "t-micro inline-flex h-6 items-center rounded-tag border px-1.5 tracking-[0.05em]";

function MoveChip({ m }: { m: ThreadMove }) {
  if (m.kind === "ask") {
    if (m.outcome === "replaced") return <span className={cn(CHIP, "border-line-strong text-faint line-through")}>Replaced</span>;
    if (m.outcome === "lapsed") return <span className={cn(CHIP, "border-line-strong text-faint")}>Lapsed</span>;
    if (m.outcome === "withdrawn") return <span className={cn(CHIP, "border-line-strong text-faint")}>Ask #{m.askNo}</span>;
    return <span className={cn(CHIP, "border-line-strong text-ink")}>Ask #{m.askNo}</span>;
  }
  if (m.kind === "withdraw") return <span className={cn(CHIP, "border-dashed border-line-strong text-muted")}>Withdrawn</span>;
  if (m.kind === "decline") return <span className={cn(CHIP, "border-line-strong text-muted")}>{m.suggested ? `Suggested ${shown(m.suggested)}` : "Declined"}</span>;
  return <span className={cn(CHIP, "border-transparent bg-accent text-accent-ink")}>{m.part ? "Released part" : "Released all"}</span>;
}

/** What the bubble says beside its chip: the ask it answers, or what became of an ask. */
function extraOf(m: ThreadMove, who: string): string | null {
  if (m.kind === "ask") {
    if (m.outcome === "replaced" || m.outcome === "lapsed") return `Ask #${m.askNo}`;
    if (m.outcome === "withdrawn") return "withdrawn later";
    return m.acceptsSuggestion ? "accepted the suggestion" : null;
  }
  if (m.kind === "withdraw") return `Ask #${m.askNo} withdrawn by ${who}`;
  return `on ask #${m.askNo}`;
}

function Bubble({ m, op }: { m: ThreadMove; op: string }) {
  const { text, foot } = useNote(m.note);
  const left = m.role === "operator";
  const who = nameOf(m.actor);
  const withdraw = m.kind === "withdraw";
  let amount: ReactNode;
  if (m.kind === "withdraw") {
    amount = (
      <>
        <Money value={shown(m.asked)} a={m.asked} size="md" tone="muted" />
        <small className="t-mono ml-2 text-[12px] font-normal text-faint">withdrawn · no money moved · still counts as an ask</small>
      </>
    );
  } else if (m.kind === "ask") {
    amount = (
      <>
        <Money value={shown(m.amount)} a={m.amount} size="md" />
        <small className="t-mono ml-2 text-[12px] font-normal text-faint">
          cap {shown(m.cap)} · rate {pct(m.rateBps)}
        </small>
      </>
    );
  } else if (m.kind === "decline") {
    amount = (
      <>
        <Money value={shown(m.asked)} a={m.asked} size="md" tone="muted" />
        <small className="t-mono ml-2 text-[12px] font-normal text-faint">
          declined{m.suggested ? ` · suggested ${shown(m.suggested)}, binds nobody` : ""}
        </small>
      </>
    );
  } else {
    amount = (
      <>
        <Money value={shown(m.amount)} a={m.amount} size="md" />
        <small className="t-mono ml-2 text-[12px] font-normal text-faint">
          escrow → {op}
          {m.part ? ` · of ${shown(m.asked)} asked` : ""} · cap at that moment {shown(m.cap)} · rate {pct(m.rateBps)}
        </small>
      </>
    );
  }
  const extra = extraOf(m, who);
  return (
    <li
      className={cn(
        "max-w-[min(560px,92%)] rounded-card border px-4 py-3.5",
        withdraw ? "border-dashed border-line-strong" : "border-line",
        left ? "self-start rounded-tl-[4px]" : "self-end rounded-tr-[4px] bg-[color-mix(in_oklab,var(--color-raised)_70%,var(--color-surface))]",
        left && !withdraw && "bg-raised",
      )}
    >
      <p className="sr-only">{left ? "Operator" : "Customer"}:</p>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[12.5px] text-faint">
        <MoveChip m={m} />
        {extra ? <span className="text-muted">{extra}</span> : null}
        <span>{withdraw ? stamp(m.at) : `${who} · ${stamp(m.at)}`}</span>
      </div>
      <p className="mt-2 leading-tight">{amount}</p>
      {text !== null ? (
        <p className="t-body mt-2 whitespace-pre-wrap break-words text-muted">
          <span aria-hidden>“</span>
          {text}
          <span aria-hidden>”</span>
        </p>
      ) : null}
      <div className="t-mono mt-2.5 flex flex-wrap items-center gap-x-3.5 gap-y-1 text-[12px] text-faint">
        {/* withdrawAsk carries no note hash, so there is no note to check */}
        {withdraw ? null : <span>{foot}</span>}
        <Hash value={m.tx} href={m.txUrl} label="transaction hash" className="-my-1" />
      </div>
    </li>
  );
}

/* ------------------------------------------------------------------ the thread */

/** Asks used out of the most a job allows, as slots. */
function AskSlots({ used, of }: { used: number; of: number }) {
  return (
    <span className="t-small flex items-center gap-2 text-muted">
      <span aria-hidden className="inline-flex gap-[3px]">
        {Array.from({ length: of }, (_, i) => (
          <i key={i} className={cn("inline-block h-2.5 w-4 rounded-[2px]", i < used ? "bg-ink" : "border border-line-strong")} />
        ))}
      </span>
      {used} of {of} asks
    </span>
  );
}

export function Thread({ job, op, cust }: { job: JobDetail; op: string; cust: string }) {
  const entries = entriesOf(job);
  const moves = movesOf(job);
  const n = job.negotiation;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="t-micro text-faint">The conversation, on chain</p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <AskSlots used={n.asks} of={n.maxAsks} />
          <span className="t-small text-faint">
            {moves.length} of at most {n.maxAsks * 2} negotiation transactions
          </span>
        </div>
      </div>
      <ol aria-label="Asks, answers and the job's steps, in chain order" className="mt-4 flex flex-col gap-3.5">
        {entries.map((e) =>
          e.type === "move" ? <Bubble key={`${e.block}:${e.logIndex}`} m={e} op={op} /> : <SystemLine key={`${e.block}:${e.logIndex}`} e={e} op={op} cust={cust} />,
        )}
        {moves.length === 0 ? (
          <li className="t-small self-center rounded-ctl border border-dashed border-line-strong px-4 py-3 text-center text-faint">
            {job.status === "Posted"
              ? "No asks yet. Asks and answers show here once someone claims the job and asks."
              : job.status === "Created"
                ? "No asks yet. Asks and answers show here once the job is funded and the operator asks."
                : ASKABLE.has(job.status)
                  ? "No asks yet. Each ask and answer shows here as it lands on chain."
                  : "No asks on this job."}
          </li>
        ) : null}
      </ol>
    </div>
  );
}
