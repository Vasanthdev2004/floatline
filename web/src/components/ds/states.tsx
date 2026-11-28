"use client";

import type { ReactNode } from "react";
import type { Loaded, Problem } from "@/lib/api";
import { API_URL } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Micro, Panel } from "./layout";

// Loading, waiting and ready, the same way on every page. Waiting says plainly why nothing is shown
// and what will appear; it never invents a number to fill the space.

const WAIT: Record<Problem, { title: string; body: string }> = {
  not_deployed: {
    title: "Waiting for the contracts to be deployed",
    body: "JobVault and FloatPool are not on chain yet. Once they are, this fills itself from their events. Nothing here is typed in by hand.",
  },
  index_unavailable: {
    title: "Waiting for the event index to catch up",
    body: "The API stopped at a range of blocks it could not verify, so it shows nothing rather than something stale. It resumes by itself when its node has the logs.",
  },
  unreachable: {
    title: "Waiting for the Floatline API",
    body: "This browser could not reach the API, so there is no chain data to show. The page reads everything from it and keeps no copy.",
  },
  not_found: { title: "No such record", body: "The API has no record under that ID." },
  bad_request: { title: "The API refused that lookup", body: "It takes a 0x wallet address or a job ID, nothing else." },
  error: { title: "The API answered with an error", body: "A chain read failed on the server. Try again in a minute." },
};

export function Waiting({ problem, message, what, className }: { problem: Problem; message?: string; what: string; className?: string }) {
  const w = WAIT[problem];
  return (
    <Panel className={cn("p-6 md:p-8", className)}>
      <div role="status">
        <Micro className="flex items-center gap-2">
          <span aria-hidden className="inline-block size-1.5 rounded-full border border-faint" />
          Waiting
        </Micro>
        <h2 className="t-h3 mt-4 text-ink">{w.title}</h2>
        <p className="t-body mt-2 max-w-[620px] text-muted">{w.body}</p>
        <p className="t-small mt-5 max-w-[620px] border-t border-line pt-4 text-faint">
          <span className="text-muted">What will show here:</span> {what}
        </p>
        {message ? <p className="t-small mt-2 text-faint">The API said: {message}</p> : null}
        {problem === "unreachable" ? <p className="t-mono mt-2 text-faint">{API_URL}</p> : null}
      </div>
    </Panel>
  );
}

export function Skeleton({ rows = 4, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("space-y-2", className)} aria-busy="true" aria-label="Loading from the Floatline API">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skel h-14" style={{ animationDelay: `${i * 120}ms`, opacity: 1 - i * 0.18 }} />
      ))}
    </div>
  );
}

/** Renders the loading, waiting and ready states of one API read. */
export function Gate<T>({ got, what, rows, loading, children }: { got: Loaded<T> | null; what: string; rows?: number; loading?: ReactNode; children: (data: T) => ReactNode }) {
  if (!got || got.state === "loading") return <>{loading ?? <Skeleton rows={rows} />}</>;
  if (got.state === "problem") return <Waiting problem={got.problem} message={got.message} what={what} />;
  return <>{children(got.data)}</>;
}
