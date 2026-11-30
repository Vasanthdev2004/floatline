"use client";

import { useEffect, useState } from "react";
import { keccak_256 } from "@noble/hashes/sha3";

// Everything the site shows comes from the Floatline backend's read-only API (backend/README.md).
// No route takes a name: lookups are by 0x address or job ID only.

// Where the API lives. In development it defaults to the local demo (npm run demo in backend/). A
// production build without NEXT_PUBLIC_API_URL has no API yet: every read then answers "not deployed",
// and the site never asks a visitor's own machine.
export const API_URL = (
  process.env.NEXT_PUBLIC_API_URL || (process.env.NODE_ENV === "development" ? "http://localhost:8787" : "")
).replace(/\/+$/, "");

export type Amount = { usdt: string; exact: string; wei: string };
export type Party = { address: string; agentId: string | null; url: string };
export type Meta = { indexedThrough?: number; lastSyncAt?: number | string; indexError?: string | null };

// Posted: the customer posted the job with the price already in escrow, and no operator has claimed it yet.
export type JobStatus = "Created" | "Funded" | "InProgress" | "Delivered" | "Accepted" | "Refunded" | "Cancelled" | "Posted";

export type Advance =
  | { status: "None" }
  | { status: string; principal: Amount; fee: Amount; rateBps: number };

export type Job = {
  jobId: string;
  status: JobStatus;
  customer?: Party;
  // null on a posted job nobody has claimed yet
  operator?: Party | null;
  price: Amount;
  budget: Amount;
  expensesRecorded: Amount;
  termsHash: string;
  deliveryHash: string | null;
  deadline: string;
  createdAt: string;
  createdTx: string;
  createdTxUrl: string;
  deliveredAt: string | null;
  disputed: boolean;
  endedAt: string | null;
  endedTx: string | null;
  endedTxUrl: string | null;
  advance: Advance;
  settlement: null | { poolRepaid: Amount; operatorNet: Amount; acceptedByCustomer: boolean; creditEarned: boolean };
  // posted jobs: posted by the customer, then claimed by any other Agent ID holder
  posted?: boolean;
  claimedAt?: string | null;
  claimedTx?: string | null;
  claimedTxUrl?: string | null;
  // only while the status is Posted: can it still be claimed, and can its operator draw an advance
  claimable?: boolean;
  advanceEligibleCustomer?: boolean | null;
  // the brief's title, when its terms file is published
  title?: string | null;
  // a posted job carries its whole brief, for the board
  brief?: Brief | null;
};

/** A published file: the bytes behind a hash on chain (GET /api/documents/:hash). */
export type Doc = { hash: string; size: number; publishedAt: string; url: string };
/** What a terms file asks for, as the customer wrote it. */
export type Brief = { title: string | null; deliverable: string | null; acceptanceCriteria: string[]; priceUSDT: string | null; budgetUSDT: string | null };
export type Documents = { terms: Doc | null; delivery: Doc | null; brief: Brief | null };

/** GET /api/reports: delivered work whose file is published, newest first. */
export type ReportRow = Job & { brief: Brief | null; excerpt: string | null; creditChange: { beforeBps: number; afterBps: number } | null };
export type Reports = Meta & { total: number; reports: ReportRow[] };

export type TimelineEvent = {
  event: string;
  contract: string;
  at: string;
  block: number;
  logIndex: number;
  tx: string;
  txUrl: string;
  args: Record<string, unknown>;
};

export type Receipt = {
  kind: "settlement" | "refund";
  tx: string;
  txUrl: string;
  at: string;
  transfers: { order: number; logIndex: number; from: string; fromLabel: string | null; to: string; toLabel: string | null; amount: Amount }[];
  poolPaidFirst: boolean | null;
};

export type JobDetail = Job & Meta & {
  operatorAgentIdHash: string;
  customerAgentIdHash: string;
  timeline: TimelineEvent[];
  receipt: Receipt | null;
  creditChange?: { beforeBps: number; afterBps: number } | null;
  documents?: Documents;
};

export type FeaturedSettlement = Meta & { job: JobDetail | null };

export type JobsList = Meta & { total: number; limit: number; offset: number; jobs: Job[] };

export type Stats = Meta & {
  jobs: { total: number; byStatus: Record<JobStatus, number> };
  holdersInteracted: number;
  gate: { count: number; target: number; reached: boolean };
  advances: { issued: number; repaid: number; writtenOff: number; principalIssued: Amount; principalRepaid: Amount; feesPaid: Amount; principalWrittenOff: Amount };
  settledVolume: Amount;
  pool: { capital: Amount; outstanding: Amount; lifetimeWrittenOff: Amount; reserve: Amount; lending: boolean; acceptingJobs: boolean };
};

/**
 * GET /api/gate: distinct Agent ID holders that called JobVault or FloatPool inside the submission window.
 * `firstTx` is the holder's first counted transaction (From is the holder, To is `firstTxContract`), so a
 * row can be checked on the explorer alone. The fields marked optional are absent from an older API.
 */
export type GateHolder = {
  address: string;
  agentId: string | null;
  firstInteraction: string | null;
  transactions: number;
  url: string;
  team: string | null;
  firstTx?: string;
  firstTxUrl?: string | null;
  firstBlock?: number;
  firstTxContract?: "JobVault" | "FloatPool";
  agentIdCheckedAt?: string | null;
};
export type GateInfo = Meta & {
  chainId: number;
  count: number;
  target: number;
  reached: boolean;
  window: { start: string | null; end: string | null };
  contracts: string[];
  contractLinks?: { name: string; address: string; url: string | null }[];
  cumulativeByDay: { date: string; count: number }[];
  holders: GateHolder[];
  outsideTeam?: number;
  /** Senders the registry said hold no Agent ID. */
  sendersWithoutAgentId: number;
  /** Senders the registry could not be read for and had never answered for: in neither number, asked again next time. */
  holderLookupUnavailable?: number;
  method: string;
};

export type Credit = Meta & {
  address: string;
  url: string;
  hasAgentId: boolean;
  note?: string;
  agentId?: string | null;
  agentIdHash?: string;
  rateBps?: number;
  limit?: Amount;
  headroom?: Amount;
  outstanding?: Amount;
  lostPrincipal?: Amount;
  creditedRepayments?: number;
  repayments?: number;
  writeOffs?: number;
  writeOffsAsCustomer?: number;
  advanceEligibleAsCustomer?: boolean;
  rateHistory?: { rateBps: number; at: string | null; reason: string; tx: string | null; txUrl: string | null; jobId: string | null }[];
  jobsAsOperator?: Job[];
  jobsAsCustomer?: Job[];
};

/** GET /api/quote: what FloatPool would advance on a job the operator has not posted yet. */
export type Quote = Meta & {
  operator: Party;
  customer: Party | null;
  price: Amount;
  budget: Amount;
  rateBps: number;
  steps: { rate: Amount; headroom: Amount; maxAdvance: Amount; budget: Amount };
  limitedBy: "rate" | "headroom" | "maxAdvance" | "budget";
  blocked: null | { code: string; message: string };
  principal: Amount;
  fee: Amount;
  atSettlement: { poolRepaid: Amount; operatorNet: Amount };
};

export type Pool = Meta & {
  floatPool: {
    address: string; url: string | null; paused: boolean; admin: string; pendingAdmin: string | null; pendingAdminAcceptableAt: string | null;
    capital: Amount; idle: Amount; outstanding: Amount; lifetimeWrittenOff: Amount; reserve: Amount; exposureUsed: Amount;
    caps: { maxTotalExposure: Amount; maxAdvance: Amount };
    queuedCapRaise: null | { maxTotalExposure: Amount; maxAdvance: Amount; executableAt: string };
    hardCeilings: { maxTotalExposure: Amount; maxAdvance: Amount };
    perId: {
      starterLimit: Amount;
      limitStep: Amount;
      maxLimit: Amount;
      minAdvance: Amount;
      minCreditPrincipal: Amount;
      pairCreditCap: number;
      startingRateBps: number;
      stepBps: number;
      penaltyBps: number;
      floorBps: number;
      capBps: number;
      feeBps: number;
    };
  };
  jobVault: {
    address: string; url: string | null; paused: boolean; admin: string; pendingAdmin: string | null; pendingAdminAcceptableAt: string | null;
    escrowed: Amount; jobPrice: { min: Amount; max: Amount; hardCeiling: Amount }; reviewPeriodSeconds: number;
  };
  safe: { address: string; url: string | null; sameAdminOnBoth: boolean };
  advanceEligibleCustomers: { address: string; agentId: string | null; url: string; since: string; tx: string; txUrl: string }[];
  token: { symbol: string; address: string; decimals: number };
  registry: string;
};

/** GET /api/pool/history: every pool event that moves money, oldest first, with the totals after it. */
export type PoolPoint = {
  at: string;
  block: number;
  event: "Deposited" | "Withdrawn" | "AdvanceIssued" | "AdvanceRepaid" | "AdvanceWrittenOff";
  jobId: string | null;
  tx: string;
  txUrl: string | null;
  amount: Amount;
  capital: Amount;
  outstanding: Amount;
  writtenOff: Amount;
};
export type PoolHistory = Meta & { points: PoolPoint[] };

export type Catalog = { chainId: number; payTo: string | null; minConfirmations: number };

export type Problem = "not_deployed" | "index_unavailable" | "unreachable" | "not_found" | "bad_request" | "error";

export type Loaded<T> =
  | { state: "loading" }
  | { state: "ok"; data: T }
  | { state: "problem"; problem: Problem; message: string };

export async function getJson<T>(path: string, signal?: AbortSignal): Promise<Loaded<T>> {
  if (!API_URL) return { state: "problem", problem: "not_deployed", message: "" };
  let res: Response;
  try {
    res = await fetch(`${API_URL}${path}`, { signal, headers: { accept: "application/json" } });
  } catch (e) {
    if ((e as Error).name === "AbortError") throw e;
    return { state: "problem", problem: "unreachable", message: "" };
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (res.ok && body && typeof body === "object") return { state: "ok", data: body as T };
  const err = (body as { error?: string; message?: string } | null) || {};
  const message = typeof err.message === "string" ? err.message : "";
  if (res.status === 503 && err.error === "not_deployed") return { state: "problem", problem: "not_deployed", message };
  if (res.status === 503) return { state: "problem", problem: "index_unavailable", message };
  if (res.status === 404) return { state: "problem", problem: "not_found", message };
  if (res.status === 400) return { state: "problem", problem: "bad_request", message };
  return { state: "problem", problem: "error", message };
}

// Reads are shared: several parts of one page asking for the same path within a few seconds get the
// same request (the home page has three readers of /api/pool), so a page never floods the API.
const shared = new Map<string, { at: number; p: Promise<Loaded<unknown>> }>();
function readShared<T>(path: string, maxAgeMs = 3000): Promise<Loaded<T>> {
  const now = Date.now();
  const hit = shared.get(path);
  if (hit && now - hit.at < maxAgeMs) return hit.p as Promise<Loaded<T>>;
  const p = getJson<T>(path);
  shared.set(path, { at: now, p });
  return p;
}

// One read per path, and again every `everyMs` when set (live numbers on the home page). `path` null
// means "nothing to ask yet" (no address typed, no job ID). A refresh that fails keeps the last good
// answer on screen rather than blanking it.
export function useApi<T>(path: string | null, everyMs?: number): Loaded<T> | null {
  const [got, setGot] = useState<{ path: string; value: Loaded<T> } | null>(null);
  useEffect(() => {
    if (!path) return;
    let live = true;
    const load = () =>
      readShared<T>(path)
        .then((value) => {
          if (!live) return;
          setGot((prev) => (prev && prev.path === path && prev.value.state === "ok" && value.state !== "ok" ? prev : { path, value }));
        })
        .catch(() => {});
    load();
    const timer = everyMs ? setInterval(load, everyMs) : undefined;
    return () => {
      live = false;
      if (timer) clearInterval(timer);
    };
  }, [path, everyMs]);
  if (!path) return null;
  return got && got.path === path ? got.value : { state: "loading" };
}

// The clock, ticking every `everyMs`, for "12s ago" labels. Starts at 0 on the server and on the first
// client paint so the static HTML and the first render agree; the first tick sets the real time.
export function useNow(everyMs = 1000): number {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, everyMs);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [everyMs]);
  return now;
}

/** "12s ago", "4m ago", "3h ago", "2d ago"; a date past a week; "" before the clock has started. */
export function ago(iso: string | null | undefined, now: number): string {
  if (!iso || !now) return "";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

const hex = (b: Uint8Array) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;

/**
 * A published file, fetched and hashed here in the browser. `matches` says whether its keccak256 is
 * the hash the chain carries, so a reader never has to trust the server for what it shows.
 */
export type CheckedDoc = { state: "loading" } | { state: "missing" } | { state: "error" } | { state: "ok"; text: string; size: number; matches: boolean; got: string };
export function useDocument(hash: string | null | undefined): CheckedDoc | null {
  const [got, setGot] = useState<{ hash: string; value: CheckedDoc } | null>(null);
  useEffect(() => {
    if (!hash || !API_URL) return;
    const ctl = new AbortController();
    fetch(`${API_URL}/api/documents/${hash}`, { signal: ctl.signal })
      .then(async (res) => {
        if (res.status === 404) return setGot({ hash, value: { state: "missing" } });
        if (!res.ok) return setGot({ hash, value: { state: "error" } });
        const bytes = new Uint8Array(await res.arrayBuffer());
        const sum = hex(keccak_256(bytes));
        setGot({ hash, value: { state: "ok", text: new TextDecoder().decode(bytes), size: bytes.length, matches: sum === hash.toLowerCase(), got: sum } });
      })
      .catch((e) => {
        if ((e as Error).name !== "AbortError") setGot({ hash, value: { state: "error" } });
      });
    return () => ctl.abort();
  }, [hash]);
  if (!hash) return null;
  return got && got.hash === hash ? got.value : { state: "loading" };
}

/** 0x3fa2…91c0: an address or hash shortened to its first 6 and last 4 characters. */
export function short(hex: string | null | undefined, head = 6, tail = 4): string {
  if (!hex) return "";
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export type Health = { ok: boolean; chainId: number; contractsDeployed: boolean; index?: { indexedThrough?: number; lastSyncAt?: number; indexError?: string | null } };

/** The network the API reads, named as it is: never claims mainnet when it is a local chain. */
export const NETWORK: Record<number, string> = { 56: "BSC mainnet", 97: "BSC testnet", 31337: "Local devnet" };
export const networkName = (chainId: number | undefined) => (chainId ? NETWORK[chainId] || `Chain ${chainId}` : "");

export const isAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
export const isJobId = (s: string) => /^0x[0-9a-fA-F]{64}$/.test(s);

// The ID or address of a detail page: from ?id= / ?address= (links inside the site, any static host),
// or from the path (/job/0x…, /credit/0x…, where the host rewrites it to this page).
export function readSubject(param: "id" | "address", segment: "job" | "credit"): string {
  if (typeof window === "undefined") return "";
  const q = new URLSearchParams(window.location.search).get(param);
  if (q) return q.trim();
  const m = window.location.pathname.match(new RegExp(`/${segment}/(0x[0-9a-fA-F]+)/?$`));
  return m ? m[1] : "";
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
}

export const pct = (bps: number | undefined) => (typeof bps === "number" ? `${(bps / 100).toFixed(bps % 100 ? 1 : 0)}%` : "");

// An amount worked out from two the API gave (advance + net), in the API's own shape.
export function amountFromWei(wei: bigint): Amount {
  const unit = 10n ** 18n;
  const cents = (wei + unit / 200n) / (unit / 100n);
  const frac = (wei % unit).toString().padStart(18, "0").replace(/0+$/, "");
  return {
    usdt: `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`,
    exact: frac ? `${wei / unit}.${frac}` : `${wei / unit}`,
    wei: wei.toString(),
  };
}

export function sumAmounts(...list: (Amount | null | undefined)[]): Amount {
  let total = 0n;
  for (const a of list) {
    try {
      if (a) total += BigInt(a.wei);
    } catch {
      /* an amount the API did not give is left out */
    }
  }
  return amountFromWei(total);
}

// Share of `whole` that `part` is, 0 to 1, for the bars.
export function share(part: Amount | null | undefined, whole: Amount | null | undefined): number {
  const w = Number(whole?.exact ?? 0);
  return w > 0 ? Math.max(0, Math.min(1, Number(part?.exact ?? 0) / w)) : 0;
}

export function whenParts(iso: string | null | undefined): { day: string; time: string } | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return {
    day: d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }),
    time: d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC",
  };
}
