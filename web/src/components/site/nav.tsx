"use client";

import NumberFlow from "@number-flow/react";
import { AnimatePresence, LayoutGroup, MotionConfig, motion } from "motion/react";
import { ArrowUpRight, Menu, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, useHealth } from "@/components/ds";
import { ThemeToggle } from "@/components/ds/theme";
import { networkName } from "@/lib/api";
import { cn } from "@/lib/utils";

// The header. At the top of a page it is a plain row on the page's own ground, its ends on the
// content edges. Once the page scrolls it gathers into a floating glass capsule: narrower, blurred,
// with a hairline and a shadow. Four things in it are alive:
//   - a pill slides under the link the pointer is on and rests on the current page's link;
//   - the network chip shows the block the index has read, and its digits roll when it moves;
//   - the call to action turns into the yellow primary once the hero's own button has scrolled away;
//   - the mark's dot rides the capsule's bottom edge as the page scrolls: the float on the line.
// Nothing here loops except the status dot's soft ping, and reduced motion stills that too.

export type NavKey = "jobs" | "credit" | "pool" | "join";

const LINKS: { key: NavKey; href: string; label: string }[] = [
  { key: "jobs", href: "/jobs/", label: "Jobs" },
  { key: "credit", href: "/credit/", label: "Credit" },
  { key: "pool", href: "/pool/", label: "Pool" },
];

/** The mark: a float resting on a line. On hover the float bobs once. */
export function Logo({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-html-link-for-pages
    <a href="/" className={cn("logo inline-flex items-center gap-2 text-[15px] font-medium tracking-[-0.01em] text-ink pointer-coarse:min-h-11", className)} aria-label="Floatline home">
      <svg aria-hidden viewBox="0 0 20 20" className="size-5 shrink-0 overflow-visible">
        <circle cx="10" cy="9" r="4" className="logo-dot fill-accent" />
        <path d="M2.5 15.25h15" strokeWidth="1.5" strokeLinecap="round" className="stroke-ink" />
      </svg>
      Floatline
    </a>
  );
}

/** Which chain the site reads, whether the index is healthy, and the block it has read up to. */
function Network({ className }: { className?: string }) {
  const h = useHealth();
  if (!h) return null;
  const bad = Boolean(h.index?.indexError);
  const ready = h.contractsDeployed && !bad;
  const block = h.index?.indexedThrough;
  return (
    <span
      className={cn("t-micro inline-flex h-8 items-center gap-2 whitespace-nowrap rounded-full px-2.5 text-faint", className)}
      title={`Chain ${h.chainId}${typeof block === "number" ? `, indexed to block ${block.toLocaleString("en-US")}` : ""}${bad ? ", the last sync failed" : !h.contractsDeployed ? ", awaiting contract deployment" : ""}`}
    >
      <span aria-hidden className="relative grid size-2 place-items-center">
        {ready ? <span className="live-ping absolute size-1.5 rounded-full bg-good" /> : null}
        <span className={cn("relative size-1.5 rounded-full", bad ? "bg-danger" : ready ? "bg-good" : "bg-faint")} />
      </span>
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
    </span>
  );
}

export function Nav({ current }: { current?: NavKey | null }) {
  const [open, setOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [past, setPast] = useState(false);
  const [hover, setHover] = useState<NavKey | null>(null);
  const ref = useRef<HTMLElement>(null);

  // One scroll listener: whether the page has left the top, whether the hero's button is gone, and
  // how far down the page is (0 to 1, written straight to a CSS variable so nothing re-renders).
  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const y = window.scrollY;
      setScrolled(y > 8);
      setPast(y > 560);
      const max = document.documentElement.scrollHeight - window.innerHeight;
      ref.current?.style.setProperty("--p", max > 0 ? Math.min(1, y / max).toFixed(4) : "0");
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
    <header ref={ref} data-solid={solid ? "" : undefined} className="nav fixed inset-x-0 top-0 z-50 px-2 pt-2 md:px-6 md:pt-3">
      <a href="#top" className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-3 focus:z-10 focus:rounded-ctl focus:bg-raised focus:px-3 focus:py-2 focus:text-[13px] focus:text-ink">
        Skip to content
      </a>

      <div className="nav-bar relative mx-auto grid h-[52px] grid-cols-[1fr_auto] items-center gap-3 rounded-full md:grid-cols-[1fr_auto_1fr]">
        <Logo />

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

        <div className="flex items-center justify-end gap-1.5">
          <Network className="mr-1 hidden lg:inline-flex" />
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
        <span aria-hidden className="nav-track pointer-events-none absolute inset-x-7 -bottom-px h-px">
          <span className="nav-float absolute bottom-0 size-[5px] rounded-full bg-accent" />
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
