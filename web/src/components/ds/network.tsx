"use client";

import type { Health } from "@/lib/api";
import { networkName, useApi } from "@/lib/api";
import { cn } from "@/lib/utils";

// Which chain the numbers come from, named truthfully: "Local devnet" on the demo chain, "BSC mainnet"
// in the pilot. A green dot when the API answers, nothing at all while it is unknown.

export function useHealth() {
  const got = useApi<Health>("/health", 30000);
  return got?.state === "ok" ? got.data : null;
}

export function NetworkChip({ className }: { className?: string }) {
  const h = useHealth();
  if (!h) return null;
  return (
    <span className={cn("t-micro inline-flex h-6 items-center gap-2 whitespace-nowrap text-faint", className)} title={`Chain ${h.chainId}`}>
      <span aria-hidden className={cn("inline-block size-1.5 rounded-full", h.index?.indexError ? "bg-danger" : "bg-good")} />
      {networkName(h.chainId)}
    </span>
  );
}
