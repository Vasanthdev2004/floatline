"use client";

import type { CSSProperties } from "react";
import { whenParts, type JobDetail } from "@/lib/api";
import { REFUND_REASON } from "@/lib/negotiation";
import { cn } from "@/lib/utils";
import { ASKING, shown, weiOf } from "./amounts";

// The job's steps, drawn from its events in chain order (spec 19, A14): a release made after
// startWork shows after "Started", where it happened. Steps still to come follow, faded; the one the
// job waits for is half filled. An ask that could still be made shows as a dashed, optional step.

type NodeState = "done" | "won" | "now" | "next" | "optional" | "end" | "lost";
type TrackNode = { key: string; label: string; state: NodeState; note?: string; danger?: boolean };

const SR: Record<NodeState, string> = {
  done: ", done",
  won: ", done: the job settled",
  now: ", the step the job waits for",
  next: ", not reached",
  optional: ", optional",
  end: ", ended here",
  lost: ", written off",
};

const BAR: Record<NodeState, string> = {
  done: "bg-accent",
  won: "bg-good",
  now: "bg-[linear-gradient(90deg,var(--color-accent)_55%,var(--color-line-strong)_55%)]",
  next: "bg-line-strong",
  optional: "h-0 border-t-[3px] border-dashed border-line-strong",
  end: "bg-muted",
  lost: "bg-danger",
};

/** "30 Nov, 14:02" (UTC). */
function stamp(iso?: string | null): string {
  const p = whenParts(iso);
  return p ? `${p.day.replace(/ \d{4}$/, "")}, ${p.time.replace(" UTC", "")}` : "";
}

const ASK_NOTE: Record<string, string> = {
  Asked: "open",
  Declined: "declined",
  Withdrawn: "withdrawn",
  Lapsed: "lapsed",
  NoRelease: "no release",
};

function nodesOf(job: JobDetail, now: number, reviewOver: boolean): TrackNode[] {
  const out: TrackNode[] = [];
  const n = job.negotiation;
  const at = (key: string, label: string, iso: string | null, state: NodeState = "done", extra?: Partial<TrackNode>) =>
    out.push({ key, label, state, note: stamp(iso), ...extra });
  const neverFunded = job.status === "Created" || job.status === "Posted" || job.status === "Cancelled";
  let asked = false;
  for (const e of job.timeline) {
    const a = e.args || {};
    switch (e.event) {
      case "JobCreated":
        if (neverFunded) at("created", "Created", e.at);
        break;
      case "JobPosted":
        if (neverFunded) at("posted", "Posted", e.at);
        break;
      case "JobClaimed":
        at("claimed", "Claimed", e.at);
        break;
      case "JobFunded":
        // a posted job is funded in its claim transaction: the claim is the step
        if (!job.posted) at("funded", "Funded", e.at);
        break;
      case "AdvanceRequested":
        if (!asked) {
          asked = true;
          const status = ASK_NOTE[n.status];
          const count = n.asks > 1 ? `${n.asks} asks` : "";
          at("asked", "Asked", e.at, "done", { note: [stamp(e.at), count, status].filter(Boolean).join(" · ") });
        }
        break;
      case "AdvanceReleased":
        // one release per job: the amount is the job's released amount
        at("released", "Released", e.at, "done", { note: [stamp(e.at), shown(n.released)].filter(Boolean).join(" · ") });
        break;
      case "WorkStarted":
        at("started", "Started", e.at);
        break;
      case "DeliverySubmitted":
        at("delivered", "Delivered", e.at);
        break;
      case "DeliveryDisputed":
        at("disputed", "Disputed", e.at, "done", { danger: true });
        break;
      case "DisputeResolved":
        at("ruling", a.refunded ? "Ruled: refund" : "Ruled: settle", e.at);
        break;
      case "JobSettled": {
        const how = job.settlement?.acceptedByCustomer ? "accepted" : job.timeline.some((x) => x.event === "DisputeResolved") ? "on the ruling" : "finalized";
        at("settled", "Settled", e.at, "won", { note: [stamp(e.at), how].join(" · ") });
        break;
      }
      case "JobRefunded": {
        const why = job.refund?.reason ? REFUND_REASON[job.refund.reason].label.toLowerCase() : "";
        at("refunded", "Refunded", e.at, "end", { note: [stamp(e.at), why].filter(Boolean).join(" · ") });
        break;
      }
      case "AdvanceWrittenOff":
        at("writtenoff", "Written off", e.at, "lost");
        break;
      case "JobCancelled":
        at("cancelled", job.posted ? "Withdrawn" : "Cancelled", e.at, "end");
        break;
    }
  }

  // what is still to come on an open job
  const late = now > 0 && Date.parse(job.deadline) <= now;
  const next = (key: string, label: string, note?: string) => out.push({ key, label, state: "next", note });
  const r = n.releasableNow;
  const canAsk = !asked && ASKING.has(job.status) && r?.askBlocker === 0 && weiOf(n.released) === 0n;
  const optional = () => out.push({ key: "ask", label: "Ask", state: "optional", note: "optional" });
  switch (job.status) {
    case "Posted":
      next("claimed", "Claimed", late ? "claims closed" : "any holder");
      next("started", "Started");
      next("delivered", "Delivered");
      next("settled", "Settled");
      break;
    case "Created":
      next("funded", "Funded", "customer to fund");
      next("started", "Started");
      next("delivered", "Delivered");
      next("settled", "Settled");
      break;
    case "Funded":
    case "InProgress":
      if (late) {
        next("refunded", "Refund", "deadline passed");
        break;
      }
      if (canAsk) optional();
      if (job.status === "Funded") next("started", "Started", "operator to start");
      next("delivered", "Delivered", job.status === "InProgress" ? "operator working" : undefined);
      next("settled", "Settled");
      break;
    case "Delivered":
      if (job.disputed) next("ruling", "Ruling", "Safe to decide");
      // without the chain's clock the API's answer does not say whether the review period is still running
      else next("settled", "Settled", job.clock?.fromChain === false ? undefined : reviewOver ? "review over" : "in review");
      break;
  }
  // the one step an open job waits for
  const i = out.findIndex((x) => x.state === "next");
  if (i >= 0) out[i] = { ...out[i], state: "now" };
  return out;
}

export function JobTrack({ job, now, reviewOver }: { job: JobDetail; now: number; reviewOver: boolean }) {
  const nodes = nodesOf(job, now, reviewOver);
  return (
    <ol
      aria-label="Steps of this job, in the order they happened"
      className="grid grid-cols-3 gap-x-1.5 gap-y-4 sm:grid-cols-4 lg:grid-cols-[repeat(var(--n),minmax(0,1fr))]"
      style={{ "--n": nodes.length } as CSSProperties}
    >
      {nodes.map((s) => (
        <li key={s.key} aria-current={s.state === "now" ? "step" : undefined} className={cn("relative min-w-0 pt-3.5", s.state === "next" && "opacity-55")}>
          <span aria-hidden className={cn("absolute inset-x-0 top-0 h-[3px] rounded-full", BAR[s.state])} />
          <p
            className={cn(
              "text-[13px] leading-5",
              s.danger || s.state === "lost" ? "text-danger" : s.state === "now" || s.state === "won" ? "font-medium text-ink" : s.state === "done" || s.state === "end" ? "text-muted" : "text-faint",
            )}
          >
            {s.label}
            <span className="sr-only">{SR[s.state]}</span>
          </p>
          {s.note ? <p className="t-mono break-words text-[11.5px] leading-5 text-faint">{s.note}</p> : null}
        </li>
      ))}
    </ol>
  );
}
