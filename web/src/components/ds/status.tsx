import { cn } from "@/lib/utils";
import type { Job } from "@/lib/api";

// Status is its own small system, separate from the brand yellow, and it is said in words, with no
// coloured dots. In a row it is the word alone: red for written off and disputed, grey once a job has
// ended. Where one status is what a card is about it is a tag: the word on a 12% tint of its hue.

export type StatusTone = "open" | "funded" | "working" | "delivered" | "good" | "danger" | "ended";

const JOB: Record<string, [string, StatusTone]> = {
  Created: ["Created", "open"],
  Funded: ["Funded", "funded"],
  InProgress: ["In progress", "working"],
  Delivered: ["Delivered", "delivered"],
  Accepted: ["Accepted", "good"],
  Refunded: ["Refunded", "ended"],
  Cancelled: ["Cancelled", "ended"],
  Posted: ["Open to claim", "open"],
};

const ADVANCE: Record<string, [string, StatusTone]> = {
  Issued: ["Advance out", "working"],
  Repaid: ["Repaid", "good"],
  WrittenOff: ["Written off", "danger"],
};

const OPEN = new Set(["Posted", "Created", "Funded", "InProgress", "Delivered"]);

/** The word and tone of a job status. A dispute on an open job is shown as "Disputed". */
export function jobState(status: string, disputed?: boolean): [string, StatusTone] {
  if (disputed && OPEN.has(status)) return ["Disputed", "danger"];
  return JOB[status] || [status, "ended"];
}
export function advanceState(status: string): [string, StatusTone] {
  return ADVANCE[status] || [status, "ended"];
}

/** The word alone: for table rows and lists. */
export function StatusWord({ status, disputed, advance, className }: { status: string; disputed?: boolean; advance?: boolean; className?: string }) {
  const [word, tone] = advance ? advanceState(status) : jobState(status, disputed);
  return (
    <span className={cn("inline-flex items-center text-[13px] leading-5 whitespace-nowrap", tone === "danger" ? "text-danger" : tone === "ended" ? "text-muted" : "text-ink", className)}>
      {word}
    </span>
  );
}

/** Tag with a 12% tint: for page headers and the one status a card is about. */
export function StatusChip({ status, disputed, advance, className }: { status: string; disputed?: boolean; advance?: boolean; className?: string }) {
  const [word, tone] = advance ? advanceState(status) : jobState(status, disputed);
  return <Chip tone={tone} className={className}>{word}</Chip>;
}

export function Chip({ tone, children, className }: { tone: StatusTone; children: React.ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center rounded-tag px-2 font-sans text-[12px] font-medium tracking-normal whitespace-nowrap",
        tone === "good" && "bg-good/12 text-good",
        tone === "danger" && "bg-danger/12 text-danger",
        tone === "open" && "bg-raised text-ink",
        (tone === "funded" || tone === "working") && "bg-info/12 text-info",
        tone === "delivered" && "bg-good/10 text-ink",
        tone === "ended" && "bg-raised text-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}

// JobVault.REVIEW_PERIOD, a constant in the contract: how long a customer has to accept or dispute.
const REVIEW_MS = 3 * 86400 * 1000;

/** "40m", "5h", "2d": a time still to run, rounded down. */
function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

type Step = Pick<Job, "status" | "disputed" | "deadline" | "deliveredAt">;

/**
 * Who has to act next on an open job, as JobVault's rules have it, and how long they have: "Customer
 * to fund", "2d left to claim", "Operator to deliver, due in 5h", "Customer to accept, 2d left". Null once the job has
 * ended. Before the clock has started (`now` 0) the time is left out.
 */
export function nextStep(job: Step, now: number): string | null {
  const due = new Date(job.deadline).getTime();
  const late = now > 0 && Number.isFinite(due) && now >= due;
  const dueIn = now > 0 && Number.isFinite(due) && !late ? `, due in ${span(due - now)}` : "";
  switch (job.status) {
    case "Posted":
      if (late) return "Deadline passed, unclaimed";
      return now > 0 && Number.isFinite(due) ? `${span(due - now)} left to claim` : "Any holder can claim";
    case "Created":
      return late ? "Deadline passed before funding" : "Customer to fund";
    case "Funded":
      return late ? "Late, customer can refund" : `Operator to start${dueIn}`;
    case "InProgress":
      return late ? "Late, customer can refund" : `Operator to deliver${dueIn}`;
    case "Delivered": {
      if (job.disputed) return "Team's Safe to rule";
      const end = job.deliveredAt ? new Date(job.deliveredAt).getTime() + REVIEW_MS : NaN;
      if (now > 0 && Number.isFinite(end) && now >= end) return "Operator can finalize";
      return now > 0 && Number.isFinite(end) ? `Customer to accept, ${span(end - now)} left` : "Customer to accept";
    }
    default:
      return null;
  }
}
