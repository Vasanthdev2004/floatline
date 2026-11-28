import { cn } from "@/lib/utils";

// Status is its own small system, separate from the brand yellow: a 6px dot and a word, and every
// state reads differently at a glance. Waiting states are rings, states where something is happening
// or has finished are filled: created a grey ring, funded a blue ring, in progress a blue dot,
// delivered a green ring (waiting for the customer), accepted and repaid a green dot, written off and
// disputed a red dot, ended (refunded, cancelled) a grey dot. The chip form adds the same hue at 12%.

export type StatusTone = "open" | "funded" | "working" | "delivered" | "good" | "danger" | "ended";

const JOB: Record<string, [string, StatusTone]> = {
  Created: ["Created", "open"],
  Funded: ["Funded", "funded"],
  InProgress: ["In progress", "working"],
  Delivered: ["Delivered", "delivered"],
  Accepted: ["Accepted", "good"],
  Refunded: ["Refunded", "ended"],
  Cancelled: ["Cancelled", "ended"],
};

const ADVANCE: Record<string, [string, StatusTone]> = {
  Issued: ["Advance out", "working"],
  Repaid: ["Repaid", "good"],
  WrittenOff: ["Written off", "danger"],
};

const OPEN = new Set(["Created", "Funded", "InProgress", "Delivered"]);

/** The word and tone of a job status. A dispute on an open job is shown as "Disputed". */
export function jobState(status: string, disputed?: boolean): [string, StatusTone] {
  if (disputed && OPEN.has(status)) return ["Disputed", "danger"];
  return JOB[status] || [status, "ended"];
}
export function advanceState(status: string): [string, StatusTone] {
  return ADVANCE[status] || [status, "ended"];
}

export function Dot({ tone, className }: { tone: StatusTone; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-full",
        tone === "open" && "border border-faint",
        tone === "funded" && "border border-info",
        tone === "working" && "bg-info",
        tone === "delivered" && "border border-good",
        tone === "good" && "bg-good",
        tone === "danger" && "bg-danger",
        tone === "ended" && "bg-faint",
        className,
      )}
    />
  );
}

/** Dot and word, no fill: for table rows and lists. */
export function StatusDot({ status, disputed, advance, className }: { status: string; disputed?: boolean; advance?: boolean; className?: string }) {
  const [word, tone] = advance ? advanceState(status) : jobState(status, disputed);
  return (
    <span className={cn("inline-flex items-center gap-2 text-[13px] leading-5 whitespace-nowrap", tone === "danger" ? "text-danger" : "text-ink", className)}>
      <Dot tone={tone} />
      {word}
    </span>
  );
}

/** Pill with a 12% tint: for page headers and the one status a card is about. */
export function StatusChip({ status, disputed, advance, className }: { status: string; disputed?: boolean; advance?: boolean; className?: string }) {
  const [word, tone] = advance ? advanceState(status) : jobState(status, disputed);
  return <Chip tone={tone} className={className}>{word}</Chip>;
}

export function Chip({ tone, children, className }: { tone: StatusTone; children: React.ReactNode; className?: string }) {
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium whitespace-nowrap",
        tone === "good" && "bg-good/12 text-good",
        tone === "danger" && "bg-danger/12 text-danger",
        tone === "open" && "bg-raised text-ink",
        (tone === "funded" || tone === "working") && "bg-info/12 text-info",
        tone === "delivered" && "bg-good/10 text-ink",
        tone === "ended" && "bg-raised text-muted",
        className,
      )}
    >
      <Dot tone={tone} />
      {children}
    </span>
  );
}
