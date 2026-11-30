"use client";

import { Identicon } from "@/components/ds/identicon";
import { Money } from "@/components/ds";
import { short, type Amount, type Job, type Party } from "@/lib/api";
import { cn } from "@/lib/utils";

// Small pieces shared by the open-work board, the reports index and a report page.

/** A party inline: its identicon and Agent ID name (or the short address). */
export function Who({ p, size = 20, className }: { p: Party | null | undefined; size?: number; className?: string }) {
  if (!p) return <span className={cn("text-faint", className)}>not claimed yet</span>;
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-2 align-middle", className)}>
      <Identicon address={p.address} size={size} className="shrink-0 rounded-[4px]" />
      <span className={cn("truncate", p.agentId ? "text-ink" : "t-mono text-muted")}>{p.agentId || short(p.address)}</span>
    </span>
  );
}

const wei = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : 0n;
  } catch {
    return 0n;
  }
};

/**
 * Where a job's price went, as one bar: the pool's repayment in yellow first, then the operator's
 * share. Before settlement the whole price sits in escrow (grey); a refund returns it to the
 * customer (grey, labelled). The proportions are the contract's own amounts.
 */
export function MoneyBar({ job, className, legend = true }: { job: Job; className?: string; legend?: boolean }) {
  const s = job.settlement;
  if (job.status === "Accepted" && s) {
    const pool = wei(s.poolRepaid);
    const total = pool + wei(s.operatorNet);
    const share = total > 0n ? Number((pool * 10000n) / total) / 100 : 0;
    return (
      <div className={className}>
        <div className="flex h-2 w-full overflow-hidden rounded-full bg-raised" role="img" aria-label={`${s.poolRepaid.usdt} USDT to the pool first, then ${s.operatorNet.usdt} USDT to the operator`}>
          {pool > 0n ? <span className="h-full bg-accent" style={{ width: `${share}%` }} /> : null}
          <span className={cn("h-full flex-1 bg-ink/70", pool > 0n && "ml-0.5")} />
        </div>
        {legend ? (
          <p className="t-small mt-2 flex flex-wrap gap-x-4 gap-y-1 text-muted">
            {pool > 0n ? (
              <span>
                Pool first <Money a={s.poolRepaid} tone="accent" />
              </span>
            ) : (
              <span>No advance</span>
            )}
            <span>
              Operator <Money a={s.operatorNet} />
            </span>
          </p>
        ) : null}
      </div>
    );
  }
  const refunded = job.status === "Refunded";
  return (
    <div className={className}>
      <div className="h-2 w-full overflow-hidden rounded-full bg-raised" role="img" aria-label={refunded ? "Refunded to the customer" : "Held in escrow"}>
        <span className={cn("block h-full w-full", refunded ? "bg-line-strong" : "bg-[repeating-linear-gradient(90deg,var(--color-line-strong)_0_6px,transparent_6px_10px)]")} />
      </div>
      {legend ? <p className="t-small mt-2 text-muted">{refunded ? <>Refunded to the customer, <Money a={job.price} /></> : <>In escrow, <Money a={job.price} /></>}</p> : null}
    </div>
  );
}

/** How much of the time to claim is left, as a thin bar that empties toward the deadline. */
export function TimeLeft({ from, to, now, className }: { from: string; to: string; now: number; className?: string }) {
  const a = Date.parse(from);
  const b = Date.parse(to);
  const left = now > 0 && b > a ? Math.max(0, Math.min(1, (b - now) / (b - a))) : 1;
  return (
    <div className={cn("h-1 w-full overflow-hidden rounded-full bg-raised", className)} aria-hidden>
      <span className="block h-full rounded-full bg-ink/60 transition-[width] duration-700" style={{ width: `${(left * 100).toFixed(1)}%` }} />
    </div>
  );
}

/** "1d 4h", "5h", "40m": a time still to run. */
export function left(to: string, now: number): string {
  if (!now) return "";
  const s = Math.floor((Date.parse(to) - now) / 1000);
  if (!Number.isFinite(s) || s <= 0) return "past the deadline";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  if (d) return `${d}d ${h}h left`;
  if (h) return `${h}h left`;
  return `${Math.max(1, Math.floor(s / 60))}m left`;
}
