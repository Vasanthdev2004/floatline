"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, Smartphone, SquareTerminal } from "lucide-react";
import { useApi, networkName, short, type Catalog, type Loaded } from "@/lib/api";
import { ActionButton, Copy, Micro, useHealth } from "@/components/ds";
import { cn } from "@/lib/utils";

// The live and interactive parts of /join: the pilot status in the page header, the sticky step index
// with its scroll-spy, and the merchant address read from /catalog. The pictures are in JoinVisuals.

/* ---------------------------------------------------------------- pilot status */

type GateInfo = { count: number; target: number; chainId?: number };

/**
 * The gate counts distinct Agent ID holders who used JobVault: created, posted, funded or claimed a
 * job, asked for part of a price early or released it.
 */
export function PilotStatus() {
  const got = useApi<GateInfo>("/api/gate");
  const health = useHealth();
  if (!got || got.state === "loading") {
    return <div className="skel h-5 w-full" aria-busy="true" aria-label="Loading the pilot status" />;
  }
  // Older gate responses omit the chain. Their /health endpoint identifies the same API's network.
  const chainId = got.state === "ok" ? got.data.chainId ?? health?.chainId : health?.chainId;
  const network = networkName(chainId);
  if (!network || got.state === "problem" || typeof got.data.count !== "number" || typeof got.data.target !== "number") {
    return (
      <p role="status" className="t-small text-muted">
        Holder count unavailable <span className="text-faint">· {network || "Network unavailable"}</span>
      </p>
    );
  }
  const { count, target } = got.data;
  return (
    <p className="t-small text-muted">
      {count.toLocaleString("en-US")} Agent ID {count === 1 ? "holder" : "holders"} used JobVault{" "}
      <span className="text-faint">· Target {target.toLocaleString("en-US")}</span>
    </p>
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

export function useSetupChainId() {
  const catalog = useApi<Catalog>("/catalog");
  const health = useHealth();
  return (catalog?.state === "ok" ? catalog.data.chainId : undefined) ?? health?.chainId;
}

export function SetupNetworkNote() {
  const chainId = useSetupChainId();
  const network = networkName(chainId);
  if (!network || chainId === 56) return null;

  return <p className="t-small mb-4 text-muted">{network} is a demo network. Use these addresses for testing only.</p>;
}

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
 * The merchant address for step 7, with its network from /catalog. Copy and address-book setup
 * are available on BSC mainnet.
 */
export function MerchantAddress({ children }: { children: ReactNode }) {
  const got = useApi<Catalog>("/catalog");
  if (!got || got.state === "loading") {
    return <div className="skel h-[92px]" aria-busy="true" aria-label="Loading the merchant address" />;
  }
  if (got.state === "problem" || !got.data.payTo) {
    return (
      <div role="status" className="card rounded-card border border-line px-4 py-3.5">
        <Micro>
          Waiting for the merchant address
        </Micro>
        <p className="t-small mt-2 text-muted">{missingWhy(got)} Do not add one from anywhere else.</p>
      </div>
    );
  }
  const addr = got.data.payTo;
  const network = networkName(got.data.chainId);
  const isMainnet = got.data.chainId === 56;
  return (
    <>
      {isMainnet ? children : <p>Add the merchant to your address book only when you have its BSC mainnet address.</p>}
      <figure className="min-w-0 card rounded-card border border-line bg-surface">
        <figcaption className="flex h-10 items-center justify-between gap-3 border-b border-line pl-4 pr-1.5">
          <span className="t-micro truncate text-faint">
            {network && !isMainnet ? "Demo merchant address" : "Merchant address"} · {network || "Network unavailable"}
          </span>
          {isMainnet ? (
            <span className="hidden md:inline-flex">
              <Copy text={addr} label="Copy the merchant address" />
            </span>
          ) : null}
        </figcaption>
        <div className="px-4 py-3.5">
          <p className="t-mono text-ink" title={addr}>
            {short(addr)}
          </p>
          <details className="group mt-2">
            <summary className="t-small inline-flex min-h-11 cursor-pointer list-none items-center gap-1 text-muted transition-colors duration-150 hover:text-ink motion-reduce:transition-none md:min-h-0 [&::-webkit-details-marker]:hidden">
              Check every character
              <ChevronDown aria-hidden strokeWidth={1.5} className="size-3.5 text-faint transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none" />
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
          {isMainnet ? <CopyWide text={addr} /> : null}
        </div>
      </figure>
    </>
  );
}
