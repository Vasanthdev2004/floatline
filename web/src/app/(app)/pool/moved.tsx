"use client";

import { useEffect } from "react";

// The old anchors on /pool and where each one lives on /rules now. An anchor with no new home opens
// the top of the page.
const ANCHORS: Record<string, string> = {
  "#powers": "#powers",
  "#disputes": "#disputes",
  "#contracts": "#contracts",
  "#capital-h": "#contract",
  "#activity-h": "#contract",
  "#limits-h": "#cap",
};

/**
 * Sends the visitor on to `to` as soon as the page runs, keeping the section they asked for. A static
 * export has no server to answer with a redirect, so this replaces the history entry instead; the
 * page around it carries a plain link for a browser without scripts.
 */
export function MovedTo({ to }: { to: string }) {
  useEffect(() => {
    const hash = ANCHORS[window.location.hash] ?? "";
    window.location.replace(`${to}${hash}`);
  }, [to]);
  return null;
}
