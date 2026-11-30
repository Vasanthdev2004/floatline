"use client";

import NumberFlow from "@number-flow/react";
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from "motion/react";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, useFreshness } from "@/components/ds";
import { ThemeToggle } from "@/components/ds/theme";
import { ago, networkName, useNow } from "@/lib/api";
import { cn } from "@/lib/utils";

// The header. At the top of a page it is a plain row on the page's own ground, its ends on the
// content edges. Once the page scrolls it gathers into a floating glass capsule: narrower, blurred,
// with a hairline and a shadow. Four things in it are alive:
//   - a pill slides under the link the pointer is on and rests on the current page's link;
//   - the network name and the block the index has read, whose digits roll when it moves;
//   - the call to action turns into the yellow primary once the hero's own button has scrolled away;
//   - the mark's dot rides the capsule's bottom edge as the page scrolls: the float on the line.
// Nothing here loops.

export type NavKey = "work" | "reports" | "jobs" | "credit" | "rules" | "join";

const LINKS: { key: NavKey; href: string; label: string }[] = [
  { key: "work", href: "/work/", label: "Open work" },
  { key: "reports", href: "/reports/", label: "Reports" },
  { key: "jobs", href: "/jobs/", label: "Jobs" },
  { key: "credit", href: "/credit/", label: "Credit" },
  { key: "rules", href: "/rules/", label: "Rules" },
];

// The mark on a 24 grid: the float drawn in the same 4x4 ordered dither as the tide, lit from the top
// left, and the line dipping where the float rests on it. Shown at 24px, one cell is one screen pixel
// (two on a 2x screen), so the dither stays crisp. The app icons use a finer 48-grid drawing of it and
// the favicon a solid one, since dither pixels turn to noise at 16px.
const MARK_FLOAT = "M9 4h6v1h-6zM8 5h8v1h-8zM7 6h10v1h-10zM7 7h9v1h-9zM6 8h12v1h-12zM6 9h8v1h-8zM15 9h1v1h-1zM17 9h1v1h-1zM6 10h9v1h-9zM16 10h1v1h-1zM7 11h5v1h-5zM13 11h1v1h-1zM15 11h1v1h-1zM7 12h6v1h-6zM14 12h1v1h-1zM16 12h1v1h-1zM8 13h2v1h-2zM11 13h1v1h-1zM13 13h1v1h-1zM10 14h1v1h-1zM12 14h1v1h-1z";
const MARK_LINE = "M3 17h4.6c1.6 0 2.4 2 4.4 2s2.8-2 4.4-2H21";

/** The mark: a float resting on a line. On hover the float bobs once. */
export function Logo({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-html-link-for-pages
    <a href="/" className={cn("logo inline-flex items-center gap-2 text-[15px] font-medium tracking-[-0.01em] text-ink pointer-coarse:min-h-11", className)} aria-label="Floatline home">
      <svg aria-hidden viewBox="0 0 24 24" className="size-6 shrink-0 overflow-visible">
        <path d={MARK_FLOAT} shapeRendering="crispEdges" className="logo-dot fill-accent" />
        <path d={MARK_LINE} fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="stroke-ink" />
      </svg>
      Floatline
    </a>
  );
}

/**
 * Which chain the site reads, the block it has read up to, and whether that is still current. While
 * all is well the rolling block number is the only sign of life. When the index has not synced for a
 * few minutes it says when it last did, and when the API stops answering it says so: the figures on
 * screen are then from the last answer.
 */
function Network({ className }: { className?: string }) {
  const { health: h, state, okAt, syncedAt } = useFreshness();
  const now = useNow(5000);
  if (!h) return null;
  const bad = Boolean(h.index?.indexError);
  const block = h.index?.indexedThrough;
  const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);
  const lag =
    state === "offline"
      ? { word: "Reconnecting", why: `The API stopped answering; these figures are from ${ago(iso(okAt), now) || "the last answer"}` }
      : state === "behind"
        ? { word: `Synced ${ago(iso(syncedAt), now)}`, why: "The index has not synced for a few minutes" }
        : null;
  return (
    <span
      role="status"
      className={cn("t-micro inline-flex h-8 items-center gap-2 whitespace-nowrap rounded-full px-2.5 text-faint", className)}
      title={`Chain ${h.chainId}${typeof block === "number" ? `, indexed to block ${block.toLocaleString("en-US")}` : ""}${bad ? ", the last sync failed" : ""}${lag ? `. ${lag.why}.` : ""}`}
    >
      {networkName(h.chainId)}
      {typeof block === "number" ? (
        <>
          <span aria-hidden className="text-line-strong">
            /
          </span>
          <span className="text-muted">
            <span className="sr-only">indexed to block {block}</span>
            <NumberFlow aria-hidden value={block} className="tabular-nums" />
          </span>
        </>
      ) : null}
      {lag ? (
        <span className="inline-flex items-center gap-2 text-muted">
          <span aria-hidden className="text-line-strong">
            ·
          </span>
          {lag.word}
        </span>
      ) : bad ? (
        <span className="text-danger">Sync failed</span>
      ) : null}
    </span>
  );
}

export function Nav({ current }: { current?: NavKey | null }) {
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [past, setPast] = useState(false);
  const [hover, setHover] = useState<NavKey | null>(null);
  const float = useRef<HTMLSpanElement>(null);

  // One scroll listener: whether the page has left the top, whether the hero's button is gone, and
  // how far down the page is (0 to 1, written straight to the float's CSS variable so nothing
  // re-renders and only the float is restyled).
  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const y = window.scrollY;
      setScrolled(y > 8);
      setPast(y > 560);
      const max = document.documentElement.scrollHeight - window.innerHeight;
      float.current?.style.setProperty("--p", max > 0 ? Math.min(1, y / max).toFixed(4) : "0");
    };
    const on = () => {
      if (!frame) frame = requestAnimationFrame(read);
    };
    read();
    window.addEventListener("scroll", on, { passive: true });
    window.addEventListener("resize", on);
    return () => {
      window.removeEventListener("scroll", on);
      window.removeEventListener("resize", on);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  // The phone menu closes on Escape.
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [open]);

  const solid = scrolled || open;
  const onPage = LINKS.some((l) => l.key === current) ? current : null;
  const lit = hover ?? onPage;

  return (
    <header data-solid={solid ? "" : undefined} className="nav fixed inset-x-0 top-0 z-50 px-2 pt-2 md:px-6 md:pt-3">
      <a href="#top" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-3 focus:z-10 focus:rounded-ctl focus:bg-raised focus:px-3 focus:py-2 focus:text-[13px] focus:text-ink">
        Skip to content
      </a>

      <div className="nav-bar relative isolate mx-auto grid h-[52px] grid-cols-[1fr_auto] items-center gap-3 rounded-full md:grid-cols-[1fr_auto_1fr]">
        <span aria-hidden className="nav-glass" />
        <Logo className="nav-l" />

        <MotionConfig reducedMotion="user">
          <LayoutGroup id="nav">
            <nav aria-label="Main" className="hidden items-center gap-0.5 md:flex" onPointerLeave={() => setHover(null)}>
              {LINKS.map((l) => {
                const here = current === l.key;
                return (
                  <a
                    key={l.key}
                    href={l.href}
                    aria-current={here ? "page" : undefined}
                    onPointerEnter={() => setHover(l.key)}
                    onFocus={() => setHover(l.key)}
                    onBlur={() => setHover(null)}
                    className={cn(
                      "relative isolate inline-flex h-8 items-center rounded-full px-3.5 text-[14px] transition-colors duration-200",
                      here || hover === l.key ? "text-ink" : "text-muted",
                    )}
                  >
                    <AnimatePresence>
                      {lit === l.key ? (
                        <motion.span
                          layoutId="nav-pill"
                          aria-hidden
                          className="nav-pill absolute inset-0 -z-10 rounded-full"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ layout: { type: "spring", stiffness: 520, damping: 40, mass: 0.8 }, opacity: { duration: 0.18 } }}
                        />
                      ) : null}
                    </AnimatePresence>
                    {l.label}
                  </a>
                );
              })}
            </nav>
          </LayoutGroup>
        </MotionConfig>

        <div className="nav-r flex items-center justify-end gap-1.5">
          {/* the capsule has no room for it beside the links: shown on the open row only (and in the phone menu),
              fading back in once this end has slid out past the links */}
          <Network className={cn("mr-1 hidden", !solid && "enter [--d:240ms] lg:inline-flex")} />
          <ThemeToggle className="rounded-full" />
          <Button
            href="/join/"
            variant={past ? "primary" : "secondary"}
            size="sm"
            arrow
            className="rounded-full pl-3.5 max-sm:hidden"
            aria-current={current === "join" ? "page" : undefined}
          >
            Join the pilot
          </Button>
          <Button
            href="/join/"
            variant={past ? "primary" : "secondary"}
            size="sm"
            className="rounded-full px-3.5 sm:hidden"
            aria-current={current === "join" ? "page" : undefined}
          >
            Join the pilot
          </Button>
          <button
            type="button"
            className="btn-icon relative inline-grid size-8 shrink-0 place-items-center rounded-full text-ink md:hidden"
            aria-expanded={open}
            aria-controls="site-menu"
            aria-label={open ? "Close the menu" : "Open the menu"}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? <X aria-hidden strokeWidth={1.75} className="size-4" /> : <Menu aria-hidden strokeWidth={1.75} className="size-4" />}
          </button>
        </div>

        {/* the float on the line: how far down the page is */}
        <span aria-hidden className="nav-track pointer-events-none absolute -bottom-px h-px">
          <span ref={float} className="nav-float absolute bottom-0 size-[5px] rounded-full bg-accent" />
        </span>
      </div>

      {open ? (
        <nav id="site-menu" aria-label="Main" className="nav-sheet enter mx-auto mt-2 rounded-[22px] border border-line-strong bg-surface p-2 md:hidden">
          {LINKS.map((l) => (
            <a
              key={l.key}
              href={l.href}
              aria-current={current === l.key ? "page" : undefined}
              className="flex h-12 items-center justify-between rounded-[14px] px-3.5 text-[16px] text-muted transition-colors duration-150 active:bg-raised aria-[current=page]:bg-raised aria-[current=page]:text-ink"
            >
              {l.label}
              <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-4 text-faint" />
            </a>
          ))}
          <div className="mt-1 flex h-11 items-center border-t border-line px-1">
            <Network />
          </div>
        </nav>
      ) : null}
    </header>
  );
}
