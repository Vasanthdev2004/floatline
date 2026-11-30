"use client";

import { useEffect, useState } from "react";
import type { Health } from "@/lib/api";
import { getJson, networkName, useApi, useNow } from "@/lib/api";
import { cn } from "@/lib/utils";

// Which chain the numbers come from, named truthfully: "Local devnet" on the demo chain, "BSC mainnet"
// in the pilot. Shown once the API answers, nothing at all while it is unknown; a failed sync says so.

export function useHealth() {
  const got = useApi<Health>("/health", 30000);
  return got?.state === "ok" ? got.data : null;
}

export function NetworkChip({ className }: { className?: string }) {
  const h = useHealth();
  if (!h) return null;
  return (
    <span className={cn("t-micro inline-flex h-6 items-center gap-2 whitespace-nowrap text-faint", className)} title={`Chain ${h.chainId}`}>
      {networkName(h.chainId)}
      {h.index?.indexError ? <span className="text-danger">Sync failed</span> : null}
    </span>
  );
}

// How fresh the numbers on screen are. Pages keep their last good answer when a refresh fails, so
// without this a stopped API would look live. Behind: the index has not synced for a while.
// Offline: the API stopped answering; the figures on screen are from the last answer.
const BEHIND_MS = 3 * 60 * 1000;
export type Freshness = { health: Health | null; state: "live" | "behind" | "offline" | null; okAt: number | null; syncedAt: number | null };

export function useFreshness(everyMs = 15000): Freshness {
  const [s, setS] = useState<{ health: Health | null; ok: boolean | null; okAt: number | null }>({ health: null, ok: null, okAt: null });
  const now = useNow(5000);
  useEffect(() => {
    let live = true;
    const check = () =>
      getJson<Health>("/health")
        .then((v) => {
          if (!live) return;
          setS((prev) => (v.state === "ok" ? { health: v.data, ok: true, okAt: Date.now() } : { ...prev, ok: false }));
        })
        .catch(() => {});
    check();
    const t = setInterval(check, everyMs);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [everyMs]);
  const sync = s.health?.index?.lastSyncAt;
  const syncedAt = typeof sync === "number" ? sync * 1000 : null;
  const state =
    s.ok === null ? null : !s.ok ? "offline" : syncedAt !== null && now > 0 && now - syncedAt > BEHIND_MS ? "behind" : "live";
  return { health: s.health, state, okAt: s.okAt, syncedAt };
}
