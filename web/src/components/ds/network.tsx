"use client";

import type { Health } from "@/lib/api";
import { networkName, useApi } from "@/lib/api";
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
