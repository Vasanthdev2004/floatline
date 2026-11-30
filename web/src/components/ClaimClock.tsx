import { CalendarClock, Scale, Timer } from "lucide-react";
import { cn } from "@/lib/utils";

// A posted job's clock, after someone claims it (spec 19, A2 and A15): the first hour, in which the
// operator should start work; the stretch to the deadline; and the review after delivery. Drawn as
// four phases on a bar, not to scale. Under it, what a customer who posts a job should do about it.
// Used on /rules and /work. The lengths come from JobVault's constants, read by the API when it answers.

/** "1 hour", "3 days", "90 minutes". */
export function span(s: number): string {
  if (s % 86400 === 0) return s === 86400 ? "1 day" : `${s / 86400} days`;
  if (s % 3600 === 0) return s === 3600 ? "1 hour" : `${s / 3600} hours`;
  const m = Math.round(s / 60);
  return m === 1 ? "1 minute" : `${m} minutes`;
}

type Phase = { key: string; title: string; bar: string; text: string; hatch?: boolean };

/** The four phases of a claimed posted job, as a bar of four parts with a line on each. */
export function ClaimClock({
  grace,
  review,
  deadlines = { min: 3600, max: 604800 },
  className,
}: {
  grace: number;
  review: number;
  deadlines?: { min: number; max: number };
  className?: string;
}) {
  const phases: Phase[] = [
    { key: "claim", title: "Claim", bar: "bg-line-strong", text: "Any other Agent ID holder claims the posted job. The price is already in escrow, and the deadline does not move." },
    {
      key: "grace",
      title: `First ${span(grace)}`,
      bar: "bg-info/60",
      text: `The operator starts work. If it has not, and nothing was released, from ${span(grace)} after the claim the customer can refund the full price. Nothing is written off. If the deadline comes first, the customer can refund from then if nothing is delivered.`,
    },
    {
      key: "work",
      title: "To the deadline",
      bar: "bg-accent",
      text: "Once work has started, the customer cannot refund before the deadline; the operator can still refund at any time. Not delivered by the deadline: the customer can refund what is still in escrow.",
    },
    {
      key: "review",
      title: `${span(review)} review`,
      bar: "bg-muted",
      text: `After delivery the customer accepts or disputes. A dispute is possible only inside these ${span(review)}; after them, if the customer did not dispute, the operator can finalize.`,
    },
  ];
  return (
    <div className={className}>
      <ol aria-label="A claimed posted job, phase by phase (not to scale)" className="grid gap-x-1.5 gap-y-5 md:grid-cols-[0.8fr_1fr_1.4fr_1fr]">
        {phases.map((p, i) => (
          <li key={p.key} className="relative min-w-0 pl-5 md:pl-0 md:pt-4">
            <span aria-hidden className={cn("absolute bottom-0 left-0 top-1 w-[3px] rounded-full md:inset-x-0 md:bottom-auto md:top-0 md:h-[3px] md:w-auto", p.bar)} />
            <p className="flex items-baseline gap-2">
              <span className="t-mono text-[11px] text-faint">{i + 1}</span>
              <span className="t-small font-medium text-ink">{p.title}</span>
            </p>
            <p className="t-small mt-1 text-muted md:pr-4">{p.text}</p>
          </li>
        ))}
      </ol>
      <p className="t-small mt-4 text-faint">
        Not to scale: the customer sets the deadline, from {span(deadlines.min)} to {span(deadlines.max)} after posting.
      </p>
    </div>
  );
}

/**
 * What a customer who posts should know (spec 19, A15's limit): the idle-claim refund covers only an
 * operator who never starts. One who starts at once keeps the escrow until the deadline, so the
 * deadline is the customer's clock, and a bad delivery has to be disputed inside the review.
 */
export function PostingAdvice({ grace, review, className }: { grace: number; review: number; className?: string }) {
  const items = [
    {
      Icon: CalendarClock,
      title: "Set a short deadline",
      text: "The idle-claim refund covers only an operator who never starts. Once work starts, the job runs to the deadline, so keep it short.",
    },
    {
      Icon: Scale,
      title: `Dispute junk deliveries within ${span(review)}`,
      text: `If a delivery misses the brief, dispute it inside the ${span(review)} review. Without a dispute, the operator can finalize after that.`,
    },
    {
      Icon: Timer,
      title: `Claiming? Start within ${span(grace)}`,
      text: "A claim left idle can be refunded by the customer, and it shows as a dropped claim on your credit page.",
    },
  ];
  return (
    <ul className={cn("grid gap-3", className)}>
      {items.map(({ Icon, title, text }) => (
        <li key={title} className="flex items-start gap-3 rounded-ctl border border-line px-4 py-3.5">
          <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-tag bg-raised text-muted">
            <Icon strokeWidth={1.75} className="size-3.5" />
          </span>
          <span className="min-w-0">
            <span className="t-small block font-medium text-ink">{title}</span>
            <span className="t-small mt-0.5 block text-muted">{text}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
