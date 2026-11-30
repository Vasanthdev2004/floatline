"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Layers, Lock, Minus, Wallet } from "lucide-react";
import { Gate, Hash, PageHeader, Panel } from "@/components/ds";
import { Identicon } from "@/components/ds/identicon";
import { useApi, useNow, type GateHolder, type GateInfo, type QualifyingEvent } from "@/lib/api";
import { cn } from "@/lib/utils";

// /proof: who has used Floatline. A wallet counts only when JobVault itself checked its Agent ID:
// a successful transaction the wallet sent straight to JobVault inside the hackathon window, of a
// kind that checks the Agent ID registry in the same transaction. Calls through any other contract
// never count. Team wallets are flagged, never dropped, so a reader can discount them. Every row
// links to the wallet and to its first counted transaction on the block explorer, so the list can
// be checked by hand even without this API.

const WHAT = "Each Agent ID holder JobVault has checked since the window opened, which call counted it, when it first did and in which transaction, how many calls it made, and whether it is a team wallet.";

/** The call that counted a wallet, in words. */
const COUNTED: Record<QualifyingEvent, string> = {
  JobCreated: "Created a job",
  JobFunded: "Funded a job",
  JobPosted: "Posted a job",
  JobClaimed: "Claimed a job",
  AdvanceRequested: "Asked for an early payment",
  AdvanceReleased: "Released an early payment",
};

const DAY = 86_400_000;
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);
const fmtDay = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const fmtWhen = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC" : "";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The days the chart spans: the submission window. A test chain runs with an open window (no start,
 * an end centuries away), so there the chart spans the first holder's day to today instead.
 */
function span(g: GateInfo, now: number) {
  const s = Date.parse(g.window.start ?? "");
  const e = Date.parse(g.window.end ?? "");
  const first = g.cumulativeByDay.length ? Date.parse(g.cumulativeByDay[0].date) : (now || Date.now()) - 7 * DAY;
  const start = Number.isFinite(s) ? s : first - DAY;
  const bounded = Number.isFinite(e) && e - start < 120 * DAY;
  const end = bounded ? e : Math.max((now || Date.now()) + DAY, start + 7 * DAY);
  return { start, end, bounded };
}

/** One point a day from the window's first day to today (or its last day), carrying the count forward. */
function series(g: GateInfo, now: number) {
  const { start, end } = span(g, now);
  const by = new Map(g.cumulativeByDay.map((d) => [d.date, d.count]));
  const last = Math.min(now || end, end);
  const pts: { t: number; n: number }[] = [];
  let n = 0;
  for (let t = Date.UTC(new Date(start).getUTCFullYear(), new Date(start).getUTCMonth(), new Date(start).getUTCDate()); t <= last; t += DAY) {
    n = by.get(dayKey(t)) ?? n;
    pts.push({ t, n });
  }
  return { start, end, pts };
}

/** Cumulative distinct holders by day, against the target line. One series, so no legend: the heading names it. */
function Growth({ g, now }: { g: GateInfo; now: number }) {
  const { start, end, pts } = useMemo(() => series(g, now), [g, now]);
  const [hover, setHover] = useState<number | null>(null);
  // Drawn at the figure's own width, so labels stay at their real size on a phone.
  const box = useRef<HTMLElement>(null);
  const [W, setW] = useState(720);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 520 ? 220 : 280;
  const pad = { l: 34, r: 16, t: 18, b: 28 };
  const top = Math.max(g.target, g.count) * 1.12;
  const x = (t: number) => pad.l + ((t - start) / (end - start)) * (W - pad.l - pad.r);
  const y = (n: number) => pad.t + (1 - n / top) * (H - pad.t - pad.b);
  const step = pts.map((p, i) => `${i ? `H${x(p.t).toFixed(1)}V` : `M${x(p.t).toFixed(1)},`}${y(p.n).toFixed(1)}`).join("");
  const lastPt = pts.at(-1);
  const area = lastPt ? `${step}H${x(lastPt.t + DAY).toFixed(1)}V${y(0)}H${x(pts[0].t).toFixed(1)}Z` : "";
  const ticks = [0, Math.round(g.target / 2), g.target];
  const days = Math.round((end - start) / DAY);
  const xTicks = [0, Math.round(days / 3), Math.round((2 * days) / 3), days].map((d) => start + d * DAY);
  const hp = hover !== null ? pts[hover] : null;

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    const t = start + ((px - pad.l) / (W - pad.l - pad.r)) * (end - start);
    const i = Math.floor((t - pts[0].t) / DAY);
    setHover(i >= 0 && i < pts.length ? i : null);
  };

  return (
    <figure ref={box} className="relative">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block h-auto w-full touch-pan-y select-none overflow-visible"
        role="img"
        aria-label={`Distinct Agent ID holders by day: ${g.count} of ${g.target} so far.`}
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        {ticks.map((n) => (
          <g key={n}>
            <line x1={pad.l} x2={W - pad.r} y1={y(n)} y2={y(n)} className="stroke-line" strokeWidth={1} strokeDasharray={n === g.target ? "4 4" : undefined} />
            <text x={pad.l - 8} y={y(n) + 4} textAnchor="end" className="fill-faint font-mono text-[11px]">
              {n}
            </text>
          </g>
        ))}
        <text x={W - pad.r} y={y(g.target) - 7} textAnchor="end" className="fill-muted text-[12px]">
          target {g.target}
        </text>
        {xTicks.map((t, i) => (
          <text key={t} x={Math.min(x(t), W - pad.r)} y={H - 8} textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"} className="fill-faint font-mono text-[11px]">
            {fmtDay(t)}
          </text>
        ))}
        {area ? <path d={area} style={{ fill: "var(--accent-fg)" }} opacity={0.12} /> : null}
        {lastPt ? (
          <>
            <path d={`${step}H${x(lastPt.t + DAY).toFixed(1)}`} fill="none" style={{ stroke: "var(--accent-fg)" }} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            <circle cx={x(lastPt.t + DAY)} cy={y(lastPt.n)} r={4.5} style={{ fill: "var(--accent-fg)" }} className="stroke-surface" strokeWidth={2} />
          </>
        ) : null}
        {hp ? (
          <g pointerEvents="none">
            <line x1={x(hp.t + DAY / 2)} x2={x(hp.t + DAY / 2)} y1={pad.t} y2={H - pad.b} className="stroke-line-strong" strokeWidth={1} />
            <circle cx={x(hp.t + DAY / 2)} cy={y(hp.n)} r={4} style={{ fill: "var(--accent-fg)" }} className="stroke-surface" strokeWidth={2} />
          </g>
        ) : null}
        <rect x={pad.l} y={pad.t} width={W - pad.l - pad.r} height={H - pad.t - pad.b} fill="transparent" />
      </svg>
      {hp ? (
        <div
          className="pointer-events-none absolute top-0 rounded-[8px] border border-line bg-surface px-3 py-2 shadow-lg"
          style={{ left: `${(x(hp.t + DAY / 2) / W) * 100}%`, transform: x(hp.t) > W * 0.6 ? "translateX(calc(-100% - 10px))" : "translateX(10px)" }}
        >
          <p className="t-micro text-faint">{fmtDay(hp.t)}</p>
          <p className="t-small mt-1 whitespace-nowrap text-ink">{plural(hp.n, "holder", "holders")}</p>
        </div>
      ) : null}
    </figure>
  );
}

/** One box on a call's path: an icon and a short name. On a phone the name can shorten or go, to keep the path on one line. */
function Node({ icon, name, phone, strong }: { icon: ReactNode; name: string; phone?: string | null; strong?: boolean }) {
  return (
    <span className={cn("flex shrink-0 items-center gap-1.5 rounded-ctl border px-1.5 py-1.5 sm:gap-2 sm:px-2.5", strong ? "border-line-strong bg-raised/50" : "border-line")}>
      <span aria-hidden className={cn("grid size-6 place-items-center rounded-tag", strong ? "bg-accent text-accent-ink" : "bg-raised text-muted")}>
        {icon}
      </span>
      {phone === undefined ? (
        <span className={cn("t-small whitespace-nowrap", strong ? "text-ink" : "text-muted")}>{name}</span>
      ) : (
        <>
          <span className={cn("t-small hidden whitespace-nowrap sm:inline", strong ? "text-ink" : "text-muted")}>{name}</span>
          {phone ? <span className="t-small whitespace-nowrap text-muted sm:hidden">{phone}</span> : <span className="sr-only sm:hidden">{name}</span>}
        </>
      )}
    </span>
  );
}

/** The wire between two boxes: solid when the call goes straight in, dashed when it is not counted. */
function Wire({ live }: { live: boolean }) {
  return <span aria-hidden className={cn("h-0 min-w-2 flex-1 border-t sm:min-w-3", live ? "border-accent" : "border-dashed border-line-strong")} />;
}

/**
 * The counting rule (A7), drawn: the three ways a holder's transaction can reach JobVault, which
 * one counts, and how many the API has seen of each. Only a direct call that makes JobVault check
 * the Agent ID counts; a call through a Safe or smart wallet never does, nor do calls that check
 * no Agent ID.
 */
function Rule({ g }: { g: GateInfo }) {
  const rows: { key: string; via: boolean; check: boolean; chip: string; calls: string; result: string; n: string }[] = [
    {
      key: "direct",
      via: false,
      check: true,
      chip: "checks the sender's Agent ID",
      calls: "createJob · postJob · fund · claimJob · requestAdvance · releaseAdvance",
      result: "Counts",
      n: plural(g.count, "wallet counted", "wallets counted"),
    },
    {
      key: "via",
      via: true,
      check: true,
      chip: "the sender is that contract",
      calls: "Any call, sent through a Safe, a relayer or a smart wallet. The transaction's To is that contract, not JobVault.",
      result: "Never counts",
      n: plural(g.indirectCalls, "transaction seen", "transactions seen"),
    },
    {
      key: "nocheck",
      via: false,
      check: false,
      chip: "no Agent ID check",
      calls: "Every other call, such as startWork, submitDelivery, acceptDelivery, declineAdvance, dispute, refund, cancel and admin calls. None of them checks the sender's Agent ID.",
      result: "Not counted",
      n: plural(g.sendersNotCounted, "wallet sent only these", "wallets sent only these"),
    },
  ];
  return (
    <ol className="grid gap-3" aria-label="Which transactions count">
      {rows.map((r) => {
        const counts = r.key === "direct";
        return (
          <li key={r.key} className={cn("grid gap-3 rounded-[10px] border p-4 md:grid-cols-[minmax(0,1fr)_180px] md:items-center md:gap-6", counts ? "border-line-strong" : "border-line")}>
            <div className="min-w-0">
              <div className="flex items-center gap-1 overflow-hidden sm:gap-1.5">
                <Node icon={<Wallet strokeWidth={1.75} className="size-3.5" />} name="Holder" phone={null} />
                <Wire live={counts} />
                {r.via ? (
                  <>
                    <Node icon={<Layers strokeWidth={1.75} className="size-3.5" />} name="Safe or smart wallet" phone="Safe or wallet" />
                    <Wire live={false} />
                  </>
                ) : null}
                <Node icon={<Lock strokeWidth={1.75} className="size-3.5" />} name="JobVault" strong={counts} />
                <span className={cn("t-micro hidden shrink-0 rounded-full border px-2 py-0.5 sm:inline", r.check ? "border-line-strong text-muted" : "border-line text-faint")}>
                  {r.chip}
                </span>
              </div>
              <p className={cn("t-small mt-2.5", counts ? "t-mono text-muted" : "text-faint")}>{r.calls}</p>
            </div>
            <div className="flex items-center gap-3 md:flex-col md:items-start md:gap-1.5">
              <span className={cn("t-small inline-flex items-center gap-1.5", counts ? "text-ink" : "text-muted")}>
                <span aria-hidden className={cn("grid size-5 place-items-center rounded-full", counts ? "bg-accent text-accent-ink" : "border border-line-strong text-faint")}>
                  {counts ? <Check strokeWidth={2.5} className="size-3" /> : <Minus strokeWidth={2.5} className="size-3" />}
                </span>
                {r.result}
              </span>
              <span className="t-small tnum text-faint">{r.n}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The first-call date, linked to that transaction on the explorer: its From is the holder and its To
 * is JobVault, so the row stands on the chain alone. A local chain has no explorer: plain date.
 */
function FirstCall({ h }: { h: GateHolder }) {
  const when = fmtWhen(h.firstInteraction);
  if (!h.firstTxUrl) return <>{when}</>;
  const what = `First counted transaction, to ${h.firstTxContract}${h.firstBlock ? ` in block ${h.firstBlock}` : ""}, on the explorer`;
  return (
    <a
      href={h.firstTxUrl}
      target="_blank"
      rel="noreferrer"
      title={what}
      aria-label={`${when}: ${what}`}
      className="underline decoration-line-strong underline-offset-4 hover:text-ink"
    >
      {when}
    </a>
  );
}

function Row({ h, i }: { h: GateHolder; i: number }) {
  return (
    <tr className="border-b border-line align-middle last:border-b-0">
      <td className="t-mono py-3 pr-3 text-faint">{i + 1}</td>
      <td className="max-w-0 py-3 pr-4">
        <span className="flex min-w-0 items-center gap-2.5" title={h.agentIdHash ? `Agent ID JobVault checked: ${h.agentIdHash}` : undefined}>
          <Identicon address={h.address} size={20} className="shrink-0 rounded-[4px]" />
          <span className={cn("truncate", h.agentId ? "text-ink" : "text-faint")}>{h.agentId || "handle not readable"}</span>
          {h.team ? <span className="t-micro shrink-0 rounded-full border border-line-strong px-2 py-0.5 text-muted">team</span> : null}
        </span>
        {/* Narrow screens drop the columns, so what counted the wallet and when sit under the name. */}
        <span className="t-small mt-1 block truncate pl-[30px] text-faint md:hidden">
          <span className="sm:hidden">{COUNTED[h.qualifiedBy]} · </span>
          {h.firstInteraction ? <FirstCall h={h} /> : null}
        </span>
      </td>
      <td className="t-small hidden py-3 pr-4 text-muted sm:table-cell">{COUNTED[h.qualifiedBy]}</td>
      <td className="hidden py-3 pr-4 lg:table-cell">
        <Hash value={h.address} href={h.url} label="address" />
      </td>
      <td className="t-small hidden whitespace-nowrap py-3 pr-4 text-muted md:table-cell">
        <FirstCall h={h} />
      </td>
      <td className="t-mono py-3 text-right text-ink">{h.transactions}</td>
    </tr>
  );
}

function Ready({ g }: { g: GateInfo }) {
  const now = useNow(60_000);
  const team = g.holders.filter((h) => h.team).length;
  const { start, end, bounded } = span(g, now);
  const daysLeft = now && bounded ? Math.max(0, Math.ceil((end - now) / DAY)) : null;
  const cells: [string, ReactNode][] = [
    ["Agent ID holders", <span key="a" className="t-num-md text-ink">{g.count}</span>],
    ["Not team wallets", <span key="b" className="t-num-md text-ink">{g.outsideTeam}</span>],
    ["Senders not counted", <span key="c" className="t-num-md text-muted">{g.sendersNotCounted}</span>],
    ["Calls through another contract", <span key="d" className="t-num-md text-muted">{g.indirectCalls}</span>],
  ];
  return (
    <>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-6 border-y border-line py-5 md:grid-cols-4">
        {cells.map(([label, v], i) => (
          <div key={label} className={cn(i % 2 ? "border-l border-line pl-4" : "", i === 2 ? "md:border-l md:border-line md:pl-4" : "")}>
            <dt className="t-micro text-faint">{label}</dt>
            <dd className="mt-2">{v}</dd>
          </div>
        ))}
      </dl>

      <Panel className="mt-8 p-5 sm:p-7">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 className="t-h3 text-ink">Distinct Agent ID holders, by day</h2>
          <p className="t-small text-faint">
            {bounded ? `${fmtDay(start)} to ${fmtDay(end)}, UTC` : `Since ${fmtDay(start)}, UTC`}
            {daysLeft !== null ? ` · ${plural(daysLeft, "day", "days")} left` : ""}
          </p>
        </div>
        <div className="mt-6">
          <Growth g={g} now={now} />
        </div>
      </Panel>

      <section className="mt-12" aria-labelledby="rule-h">
        <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-line pb-3">
          <h2 id="rule-h" className="t-h3 text-ink">
            What counts
          </h2>
          <p className="t-small text-faint">Only a direct call where JobVault checked the Agent ID</p>
        </div>
        <p className="t-body mt-4 max-w-[68ch] text-muted">
          The calls that count all make JobVault ask the Agent ID registry about the sender, and revert if it has none. So a counted transaction is the contract&apos;s own proof the wallet held an Agent ID at that block. A call through another contract is never counted, even if a holder signed it.
        </p>
        <div className="mt-5">
          <Rule g={g} />
        </div>
      </section>

      <section className="mt-12" aria-labelledby="holders-h">
        <div className="flex flex-wrap items-baseline justify-between gap-3 border-b border-line pb-3">
          <h2 id="holders-h" className="t-h3 text-ink">
            Every holder, in order of first call
          </h2>
          <p className="t-small text-faint">{team ? `${team} flagged as team` : "None flagged as team"}</p>
        </div>
        {g.holders.length ? (
          <table className="w-full table-fixed border-collapse text-left">
            <thead>
              <tr className="t-micro border-b border-line text-faint">
                <th scope="col" className="w-10 py-3 pr-3 font-medium">
                  #
                </th>
                <th scope="col" className="py-3 pr-4 font-medium">
                  Agent ID
                </th>
                <th scope="col" className="hidden w-[200px] py-3 pr-4 font-medium sm:table-cell">
                  Counted by
                </th>
                <th scope="col" className="hidden w-[210px] py-3 pr-4 font-medium lg:table-cell">
                  Wallet
                </th>
                <th scope="col" className="hidden w-[170px] py-3 pr-4 font-medium md:table-cell">
                  First call
                </th>
                <th scope="col" className="w-14 py-3 text-right font-medium">
                  Calls
                </th>
              </tr>
            </thead>
            <tbody>
              {g.holders.map((h, i) => (
                <Row key={h.address} h={h} i={i} />
              ))}
            </tbody>
          </table>
        ) : (
          <p className="t-body py-6 text-muted">No Agent ID holder has called JobVault inside the window yet.</p>
        )}
      </section>

      <section className="mt-12 grid gap-6 md:grid-cols-2" aria-label="How this is counted">
        <Panel className="p-5 sm:p-7">
          <h2 className="t-h3 text-ink">How this is counted</h2>
          <p className="t-body mt-3 text-muted">{g.method}</p>
          <p className="t-body mt-3 text-muted">
            A wallet counts once however many calls it made. Team wallets are the wallets the team names; they stay in the count and carry a flag.
          </p>
        </Panel>
        <Panel className="p-5 sm:p-7">
          <h2 className="t-h3 text-ink">Check it yourself</h2>
          <p className="t-body mt-3 text-muted">
            Each first-call date opens that wallet&apos;s first counted transaction on the explorer: its From is the wallet and its To is JobVault. The handle is read from the Agent ID registry now, for display; the Agent ID JobVault checked at the time shows when you hover the name.
          </p>
          <ul className="mt-4 space-y-2">
            {g.contractLinks.map((c) => (
              <li key={c.address} className="flex flex-wrap items-center gap-x-3">
                <span className="t-small w-[84px] text-faint">{c.name}</span>
                <Hash value={c.address} href={c.url} label="contract" />
              </li>
            ))}
          </ul>
        </Panel>
      </section>
    </>
  );
}

export function ProofView() {
  const got = useApi<GateInfo>("/api/gate", 60_000);
  const g = got?.state === "ok" ? got.data : null;
  return (
    <>
      <PageHeader
        title="Who has used it"
        lead="Every Agent ID holder JobVault has checked since the hackathon opened, by a transaction sent straight to it. Read from the chain. Team wallets are flagged, not hidden."
        aside={
          g ? (
            <div className="text-right">
              <p className="t-micro text-faint">Holders so far</p>
              <p className="mt-2">
                <span className="t-num-xl text-ink">{g.count}</span>
                <span className="t-num-md text-faint"> / {g.target}</span>
              </p>
            </div>
          ) : null
        }
      />
      <Gate got={got} what={WHAT} rows={5}>
        {(data) => <Ready g={data} />}
      </Gate>
    </>
  );
}
