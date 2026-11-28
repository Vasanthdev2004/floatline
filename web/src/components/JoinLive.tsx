"use client";

import { useEffect, useState } from "react";
import { Check, ChevronDown, Smartphone, SquareTerminal } from "lucide-react";
import { useApi, networkName, short, type Catalog, type Loaded } from "@/lib/api";
import { ActionButton, Copy, Count, Micro, useHealth } from "@/components/ds";
import { cn } from "@/lib/utils";

// The live and interactive parts of /join: the pilot status in the page header, the sticky step index
// with its scroll-spy, and the merchant address read from /catalog. The pictures are in JoinVisuals.

/* ---------------------------------------------------------------- pilot status */

type GateInfo = { count: number; target: number; chainId?: number };

/** Up to this many holders the status is drawn one cell per holder; above it, as a bar. */
const MAX_CELLS = 60;

/**
 * "7 of 30 Agent ID holders have taken part", read from /api/gate, drawn as one cell per place in the
 * pilot: taken places in ink, open ones in grey. Never yellow. It fills the header's 4-column slot
 * (the page stretches that slot), so its left edge sits on column 9.
 */
export function PilotStatus() {
  const got = useApi<GateInfo>("/api/gate");
  const health = useHealth();
  if (!got || got.state === "loading") {
    return <div className="skel h-[148px] w-full" aria-busy="true" aria-label="Loading the pilot status" />;
  }
  // Older gate responses omit the chain. Their /health endpoint identifies the same API's network.
  const chainId = got.state === "ok" ? got.data.chainId ?? health?.chainId : health?.chainId;
  const network = networkName(chainId);
  if (!network || got.state === "problem" || typeof got.data.count !== "number" || typeof got.data.target !== "number") {
    return (
      <div role="status" className="card w-full rounded-card border border-line bg-surface p-5">
        <Micro>{network || "Network unavailable"}</Micro>
        <p className="t-small mt-2 text-muted">Holder count unavailable.</p>
      </div>
    );
  }
  const { count, target } = got.data;
  const fill = target > 0 ? Math.min(1, Math.max(0, count / target)) : 0;
  const cells = target > 0 && target <= MAX_CELLS ? target : 0;
  const taken = Math.min(count, cells);
  return (
    <div className="card-dither w-full card rounded-card border border-line bg-surface p-5">
      <div className="flex items-baseline justify-between gap-4">
        <div>
          <Micro>Pilot participation</Micro>
          <p className="t-small mt-1 text-ink">{network}</p>
        </div>
        <p className="flex items-baseline gap-1.5">
          <span className="sr-only">
            {count} of {target} Agent ID holders have taken part on {network}
          </span>
          <span aria-hidden className="flex items-baseline gap-1.5">
            <Count n={count} size="md" />
            <span className="t-small text-faint">of</span>
            <span className="t-small tnum text-muted">{target.toLocaleString("en-US")}</span>
          </span>
        </p>
      </div>
      {cells ? (
        <div aria-hidden className="mt-4 grid grid-cols-10 gap-1.5">
          {Array.from({ length: cells }, (_, i) => (
            <span key={i} className={cn("aspect-square rounded-[3px]", i < taken ? "bg-ink" : "bg-raised-2")} />
          ))}
        </div>
      ) : (
        <div aria-hidden className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-raised-2">
          <div className="h-full rounded-full bg-ink" style={{ width: `${fill * 100}%` }} />
        </div>
      )}
      <p className="t-small mt-4 text-muted">
        {chainId === 31337
          ? "Demo holders who called JobVault or FloatPool."
          : "Agent ID holders who called JobVault or FloatPool."}
      </p>
    </div>
  );
}

/* ---------------------------------------------------------------- step index */

export type StepRef = { id: string; title: string; where?: "phone" | "agent" };

/** Where the reading band starts: just under the 84px scroll padding, so a step reached by its link owns it. */
const BAND_TOP = 96;

/**
 * The sticky index of the guide. The topmost step inside the reading band (96px from the top down to
 * 40% of the screen) gets the 2px accent bar (the page's one "now" marker) and ink text; the steps
 * before it get a tick, the ones after stay grey. Each row also shows where its step happens (phone
 * or agent). Before the reader reaches step 1 nothing is marked. Desktop only: on phones each step
 * carries its own number.
 */
export function StepIndex({ steps }: { steps: StepRef[] }) {
  const [active, setActive] = useState("");
  const key = steps.map((s) => s.id).join("|");

  useEffect(() => {
    const ids = key.split("|");
    const els = ids.map((id) => document.getElementById(id)).filter((el): el is HTMLElement => el !== null);
    if (!els.length || typeof IntersectionObserver === "undefined") return;
    const inBand = new Map<string, boolean>();
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) inBand.set(e.target.id, e.isIntersecting);
        const first = ids.find((id) => inBand.get(id));
        if (first) setActive(first);
        // Nothing in the band and the guide still below it: the reader has not reached step 1 yet.
        else if (els[0].getBoundingClientRect().top > BAND_TOP) setActive("");
      },
      { rootMargin: `-${BAND_TOP}px 0px -60% 0px` },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [key]);

  const at = steps.findIndex((s) => s.id === active);

  return (
    <nav aria-label="Setup steps">
      <ol className="border-l border-line">
        {steps.map((s, i) => {
          const on = i === at;
          const done = at > i;
          const Where = s.where === "phone" ? Smartphone : s.where === "agent" ? SquareTerminal : null;
          return (
            <li key={s.id}>
              <a
                href={`#${s.id}`}
                aria-current={on ? "step" : undefined}
                onClick={() => setActive(s.id)}
                className={cn(
                  "-ml-px flex items-center gap-3 border-l-2 py-2 pl-4 pr-2 transition-colors duration-150",
                  on ? "border-accent text-ink" : "border-transparent text-muted hover:text-ink",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "t-mono grid size-6 shrink-0 place-items-center rounded-full transition-colors duration-150",
                    on ? "bg-raised-2 text-ink" : "bg-raised text-faint",
                  )}
                >
                  {done ? <Check strokeWidth={2} className="size-3" /> : i + 1}
                </span>
                <span className="t-small min-w-0 flex-1">{s.title}</span>
                {Where ? (
                  <Where
                    aria-hidden
                    strokeWidth={1.5}
                    className={cn("size-3.5 shrink-0 transition-colors duration-150", on ? "text-muted" : "text-faint/70")}
                  />
                ) : null}
                {done ? <span className="sr-only"> (read)</span> : null}
              </a>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/* ---------------------------------------------------------------- merchant address */

/** 2361 8e81 E3f5 …: the 40 hex characters in groups of four, to check against the address book entry. */
function groups(addr: string): string[] {
  const hex = addr.replace(/^0x/i, "");
  const out: string[] = [];
  for (let i = 0; i < hex.length; i += 4) out.push(hex.slice(i, i + 4));
  return out;
}

/** What to say when /catalog gives no merchant address, one line per cause. */
function missingWhy(got: Loaded<Catalog>): string {
  if (got.state !== "problem") return "The API has no merchant address set yet.";
  if (got.problem === "unreachable") return "The Floatline API cannot be reached from this browser right now.";
  if (got.problem === "not_deployed") return "The contracts are not deployed yet.";
  if (got.problem === "index_unavailable") return "The API cannot read the chain right now.";
  return "The API answered with an error.";
}

/** The full-width copy button for phones: 44px tall, since this is the one thing a phone user must copy. */
function CopyWide({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <ActionButton
      className="mt-4 h-11 w-full md:hidden"
      aria-live="polite"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => {
            setDone(true);
            setTimeout(() => setDone(false), 1600);
          },
          () => {},
        );
      }}
    >
      {done ? (
        <>
          <Check aria-hidden strokeWidth={1.75} className="size-4 text-good" />
          Copied
        </>
      ) : (
        "Copy address"
      )}
    </ActionButton>
  );
}

/**
 * The merchant address for step 5, read from /catalog, with the network it belongs to. Shown
 * shortened with copy; every character is one click away, in groups of four, so it can be checked
 * against the address book entry. Nothing is shown when the API gives no address.
 */
export function MerchantAddress() {
  const got = useApi<Catalog>("/catalog");
  if (!got || got.state === "loading") {
    return <div className="skel h-[92px]" aria-busy="true" aria-label="Loading the merchant address" />;
  }
  if (got.state === "problem" || !got.data.payTo) {
    return (
      <div role="status" className="card rounded-card border border-line px-4 py-3.5">
        <Micro className="flex items-center gap-2">
          <span aria-hidden className="inline-block size-1.5 rounded-full border border-faint" />
          Waiting for the merchant address
        </Micro>
        <p className="t-small mt-2 text-muted">{missingWhy(got)} Do not add one from anywhere else.</p>
      </div>
    );
  }
  const addr = got.data.payTo;
  const network = networkName(got.data.chainId);
  return (
    <figure className="min-w-0 card rounded-card border border-line bg-surface">
      <figcaption className="flex h-10 items-center justify-between gap-3 border-b border-line pl-4 pr-1.5">
        <span className="t-micro truncate text-faint">
          Merchant address{network ? ` · ${network}` : ""}
        </span>
        <span className="hidden md:inline-flex">
          <Copy text={addr} label="Copy the merchant address" />
        </span>
      </figcaption>
      <div className="px-4 py-3.5">
        <p className="t-mono text-ink" title={addr}>
          {short(addr)}
        </p>
        <details className="group mt-2">
          <summary className="t-small inline-flex min-h-11 cursor-pointer list-none items-center gap-1 text-muted transition-colors duration-150 hover:text-ink md:min-h-0 [&::-webkit-details-marker]:hidden">
            Check every character
            <ChevronDown aria-hidden strokeWidth={1.5} className="size-3.5 text-faint transition-transform duration-150 group-open:rotate-180" />
          </summary>
          <p className="t-mono mt-3 flex items-start gap-3">
            <span className="text-faint">0x</span>
            <span className="grid w-fit grid-cols-5 gap-x-3 gap-y-1 text-ink">
              {groups(addr).map((g, i) => (
                <span key={i}>{g}</span>
              ))}
            </span>
          </p>
        </details>
        <CopyWide text={addr} />
      </div>
    </figure>
  );
}
