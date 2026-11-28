"use client";

import { useState } from "react";
import { ArrowUpRight, Check, Copy as CopyIcon } from "lucide-react";
import { short } from "@/lib/api";
import { cn } from "@/lib/utils";
import { iconButtonClass } from "./button";

// Addresses and hashes: always shortened to 0x3fa2…91c0 in mono 13px, with the full value one click
// away (copy) and the record one click away (BscScan). Never a wrapped 42-character wall.

export function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className={iconButtonClass}
      aria-label={done ? "Copied" : `${label}: ${text}`}
      title={done ? "Copied" : label}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1600);
          },
          () => {},
        );
      }}
    >
      {done ? <Check aria-hidden strokeWidth={1.75} className="size-3.5 text-good" /> : <CopyIcon aria-hidden strokeWidth={1.5} className="size-3.5" />}
    </button>
  );
}

/** An icon-only link to the record on the block explorer. */
export function Ext({ href, label = "Open on BscScan" }: { href: string | null | undefined; label?: string }) {
  if (!href) return null;
  return (
    <a className={iconButtonClass} href={href} target="_blank" rel="noreferrer" aria-label={label} title={label}>
      <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-3.5" />
    </a>
  );
}

/** A shortened hash or address with copy and (optionally) the explorer link. */
export function Hash({
  value,
  href,
  copy = true,
  label,
  className,
}: {
  value: string | null | undefined;
  href?: string | null;
  copy?: boolean;
  label?: string;
  className?: string;
}) {
  if (!value) return <span className="t-small text-faint">Not recorded yet</span>;
  return (
    <span className={cn("inline-flex items-center gap-0.5", className)}>
      <span className="t-mono mr-1 text-muted" title={value}>
        {short(value)}
      </span>
      {copy ? <Copy text={value} label={label ? `Copy ${label}` : "Copy"} /> : null}
      <Ext href={href} />
    </span>
  );
}

/**
 * One party of a job: the role in micro type, the Agent ID name the chain gives (or a plain
 * "No Agent ID name"), and the shortened address with copy and explorer link. `credit` adds a link
 * to that address's credit page.
 */
export function Party({
  p,
  role,
  credit = false,
  className,
}: {
  p: { address: string; agentId?: string | null; url?: string | null } | undefined | null;
  role?: string;
  credit?: boolean;
  className?: string;
}) {
  if (!p) return <span className="t-small text-faint">Not given</span>;
  return (
    <div className={cn("min-w-0", className)}>
      {role ? <p className="t-micro mb-1.5 text-faint">{role}</p> : null}
      <p className={cn("truncate text-[15px] leading-6", p.agentId ? "text-ink" : "text-faint")}>{p.agentId || "No Agent ID name"}</p>
      <div className="-ml-1 flex flex-wrap items-center gap-x-3">
        <Hash value={p.address} href={p.url} label="address" className="pl-1" />
        {credit ? (
          <a href={`/credit/?address=${p.address}`} className="t-small text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-ink hover:decoration-ink">
            Credit
          </a>
        ) : null}
      </div>
    </div>
  );
}
