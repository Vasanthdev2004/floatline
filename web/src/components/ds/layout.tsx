import type { CSSProperties, ReactNode } from "react";
import { cn } from "@/lib/utils";

// Page structure. One 12-column grid at 1192px (wrap), three splits only (5/7, 4/8, 6/6), 128px
// section padding on desktop. Sections are told apart by how they open, not by a border on each.

/** Stagger for the one-time entrance (`enter` / `enter-lg` in globals.css). */
export const delay = (ms: number) => ({ "--d": `${ms}ms` }) as CSSProperties;

export function Section({ id, className, inner, children, label }: { id?: string; className?: string; inner?: string; children: ReactNode; label?: string }) {
  return (
    <section id={id} aria-labelledby={label} className={cn("section-y", className)}>
      <div className={cn("wrap", inner)}>{children}</div>
    </section>
  );
}

/** 11px mono capitals, faint: labels, table headers, FIG labels. */
export function Micro({ children, className, id, as: Tag = "p" }: { children: ReactNode; className?: string; id?: string; as?: "p" | "span" | "h2" | "h3" | "dt" | "div" }) {
  return <Tag id={id} className={cn("t-micro text-faint", className)}>{children}</Tag>;
}

/** A two-tone heading: first part in ink, second in faint. `stack` puts them on two lines. */
export function TwoTone({ a, b, stack }: { a: ReactNode; b: ReactNode; stack?: boolean }) {
  return (
    <>
      <span className={cn("text-ink", stack && "block")}>{a}</span>
      {stack ? null : " "}
      <span className={cn("text-faint", stack && "block")}>{b}</span>
    </>
  );
}

/** Split section header: h2 in columns 1-5, lead in columns 7-12, bottoms aligned. */
export function SplitHeader({ id, title, lead, kicker, className }: { id?: string; title: ReactNode; lead?: ReactNode; kicker?: ReactNode; className?: string }) {
  return (
    <header className={cn("grid gap-5 md:grid-cols-12 md:gap-6", className)}>
      <div className="md:col-span-6 lg:col-span-5">
        {kicker ? <Micro className="mb-5">{kicker}</Micro> : null}
        <h2 id={id} className="t-h2">
          {title}
        </h2>
      </div>
      {lead ? <div className="t-lead max-w-[560px] text-muted md:col-span-6 md:self-end lg:col-span-6 lg:col-start-7">{lead}</div> : null}
    </header>
  );
}

/** A surface: #12161b, one hairline, radius 12. */
export function Panel({ className, children, as: Tag = "div" }: { className?: string; children: ReactNode; as?: "div" | "section" | "article" | "aside" }) {
  return <Tag className={cn("card rounded-card border border-line bg-surface", className)}>{children}</Tag>;
}

/** The top of a data or document page: optional back link and kicker, h1, lead, and a slot on the right. */
export function PageHeader({ title, lead, back, kicker, aside, actions, className }: { title: ReactNode; lead?: ReactNode; back?: { href: string; label: string }; kicker?: ReactNode; aside?: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <header className={cn("pb-10 pt-[124px] md:pb-14 md:pt-[148px]", className)}>
      {back ? (
        <a href={back.href} className="t-small mb-8 inline-flex items-center gap-1.5 text-muted transition-colors hover:text-ink">
          <span aria-hidden>←</span> {back.label}
        </a>
      ) : null}
      <div className="grid gap-6 md:grid-cols-12 md:items-end">
        <div className="md:col-span-8">
          {kicker ? <div className="mb-4">{kicker}</div> : null}
          <h1 className="t-h1 text-ink">{title}</h1>
          {lead ? <p className="t-lead mt-4 max-w-[600px] text-muted">{lead}</p> : null}
          {actions ? <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2">{actions}</div> : null}
        </div>
        {aside ? <div className="md:col-span-4 md:justify-self-end">{aside}</div> : null}
      </div>
    </header>
  );
}

/** label ........ value: a dotted-leader row, for ceilings and parameters. */
export function Leader({ label, children, className }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cn("flex items-baseline gap-3 py-2", className)}>
      <span className="t-small shrink-0 text-muted">{label}</span>
      <span aria-hidden className="min-w-4 flex-1 translate-y-[-3px] border-b border-dotted border-line-strong" />
      {/* may wrap at phone width instead of running past the panel's edge */}
      <span className="min-w-0 text-balance text-right text-[14px] text-ink">{children}</span>
    </div>
  );
}
