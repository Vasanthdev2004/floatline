"use client";

import NumberFlow from "@number-flow/react";
import { ArrowDown, ArrowRight, ArrowUpRight, LockKeyhole, RotateCcw } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button, Money, useHealth } from "@/components/ds";
import { networkName, short, useApi, type FeaturedSettlement, type JobDetail, type Loaded } from "@/lib/api";
import { cn } from "@/lib/utils";
import styles from "./hero.module.css";

type Leg = {
  amount: string;
  title: string;
  note: string;
  pool?: boolean;
};

type Settlement = {
  price: string;
  legs: Leg[];
  credit: JobDetail["creditChange"];
  poolShare: number;
  job?: { id: string; txUrl: string; poolPaidFirst: boolean };
};

const EXAMPLE: Settlement = {
  price: "3.00",
  legs: [
    { amount: "1.53", title: "Pool repaid first", note: "1.50 advance + 0.03 fee", pool: true },
    { amount: "1.47", title: "Operator paid the remainder", note: "Paid from the same escrow" },
  ],
  credit: { beforeBps: 5000, afterBps: 5500 },
  poolShare: 51,
};

const RATE_FORMAT = { style: "percent", maximumFractionDigits: 2 } as const;
const RATE_TIMING = { duration: 450, easing: "cubic-bezier(0.16, 1, 0.3, 1)" };
const TRACE_TIMING = { duration: 0.47, ease: [0.32, 0.72, 0, 1] as const };
const PHASES = [40, 550, 1090];

function indexedSettlement(job: JobDetail | null): Settlement | null {
  if (!job?.receipt || job.receipt.kind !== "settlement") return null;
  const receipt = job.receipt;
  const advance = "principal" in job.advance ? job.advance : null;
  const transfers = receipt.transfers
    .filter((transfer) => transfer.fromLabel === "JobVault" && (transfer.toLabel === "FloatPool" || transfer.toLabel === "Operator"))
    .sort((a, b) => a.order - b.order);
  if (!transfers.some((transfer) => transfer.toLabel === "Operator")) return null;

  const pool = transfers.find((transfer) => transfer.toLabel === "FloatPool");
  const poolShare = pool ? Math.min(100, (Number(pool.amount.exact) / Number(job.price.exact)) * 100) : 0;

  return {
    price: job.price.usdt,
    legs: transfers.map((transfer) => {
      const pool = transfer.toLabel === "FloatPool";
      return {
        amount: transfer.amount.usdt,
        title: pool ? (receipt.poolPaidFirst ? "Pool repaid first" : "Pool repaid") : "Operator paid",
        note: pool && advance ? `${advance.principal.usdt} advance + ${advance.fee.usdt} fee` : `Transfer log ${transfer.logIndex}`,
        pool,
      };
    }),
    credit: job.creditChange,
    poolShare,
    job: { id: job.jobId, txUrl: receipt.txUrl, poolPaidFirst: receipt.poolPaidFirst === true },
  };
}

function sourceLabel(loaded: Loaded<FeaturedSettlement> | null, deployed: boolean | undefined) {
  if (deployed === false || (loaded?.state === "problem" && loaded.problem === "not_deployed")) return "Pilot in preparation";
  if (loaded?.state === "problem") return loaded.problem === "index_unavailable" ? "Index catching up" : "Activity unavailable";
  if (loaded?.state === "ok" && !loaded.data.job) return "Awaiting the first settlement";
  return "Agent ID pilot";
}

function SettlementBoard({ settlement, network, canOpenExplorer }: { settlement: Settlement; network: string; canOpenExplorer: boolean }) {
  const [phase, setPhase] = useState(3);
  const reduced = useReducedMotion();
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const playing = phase < 3 && !reduced;
  const { price, legs, credit, poolShare, job } = settlement;
  const hasPool = legs.some((leg) => leg.pool);
  const showPoolOrder = !job || job.poolPaidFirst;
  const progress = !playing || phase > 1 || (phase === 1 && !hasPool) ? 1 : phase === 1 ? 0.55 : 0;

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  function replay() {
    if (playing || reduced) return;
    timers.current.forEach(clearTimeout);
    setPhase(0);
    timers.current = PHASES.map((ms, i) => setTimeout(() => setPhase(i + 1), ms));
  }

  return (
    <article aria-labelledby="receipt-title" className={cn("app-frame", styles.board)} data-playing={playing || undefined}>
      <div className={styles.boardHeader}>
        <div className={styles.receiptIdentity}>
          <span className={cn(styles.signal, job && styles.signalIndexed)} aria-hidden />
          <div>
            <p id="receipt-title" className={styles.receiptTitle}>Settlement receipt</p>
            <p>{job ? [network, short(job.id)].filter(Boolean).join(" · ") : "Worked example"}</p>
          </div>
        </div>
        {job ? (
          <a
            className={styles.receiptLink}
            href={canOpenExplorer && job.txUrl ? `${job.txUrl}#eventlog` : `/job/?id=${job.id}#breakdown`}
            target={canOpenExplorer && job.txUrl ? "_blank" : undefined}
            rel={canOpenExplorer && job.txUrl ? "noreferrer" : undefined}
          >
            {canOpenExplorer && job.txUrl ? "Transfer logs" : "Open job"}
            <ArrowUpRight aria-hidden size={14} />
          </a>
        ) : (
          <span className={styles.receiptSource}>USDT</span>
        )}
      </div>

      <div className={styles.ledger}>
        <div className={styles.rail} aria-hidden>
          <motion.span
            className={styles.railFill}
            initial={false}
            animate={{ scaleY: progress }}
            transition={!playing || phase === 0 ? { duration: 0 } : TRACE_TIMING}
          />
          {playing ? (
            <motion.span
              className={styles.packet}
              initial={{ top: "0%", opacity: 0 }}
              animate={{ top: `${Math.min(1, progress) * 100}%`, opacity: phase === 0 ? 0 : 1 }}
              transition={TRACE_TIMING}
            />
          ) : null}
        </div>

        <div className={styles.escrow}>
          <span className={styles.lock} aria-hidden><LockKeyhole size={17} strokeWidth={1.6} /></span>
          <div className={styles.escrowAmount}>
            <p>Job price in escrow</p>
            <Money value={price} size="xl" />
          </div>
          {showPoolOrder ? (
            <span className={styles.oneTx}><span /> One transaction</span>
          ) : null}
        </div>

        <ol className={styles.transfers} aria-label="Payout order">
          {legs.map((leg, i) => (
            <li
              key={i}
              className={styles.transfer}
              data-pool={leg.pool || undefined}
              data-current={playing && phase === i + 1 || undefined}
            >
              <span className={styles.node} aria-hidden />
              <div className={styles.transferText}>
                <p>{leg.title}</p>
                <span>{leg.note}</span>
              </div>
              <Money value={leg.amount} tone={leg.pool ? "accent" : "ink"} className={styles.transferValue} />
            </li>
          ))}
        </ol>
        {poolShare > 0 ? (
          <div className={styles.allocation} aria-hidden>
            <motion.span
              style={{ width: `${poolShare}%` }}
              initial={false}
              animate={{ scaleX: !playing || phase > 1 ? 1 : 0 }}
              transition={!playing || phase === 0 ? { duration: 0 } : TRACE_TIMING}
            />
          </div>
        ) : null}
      </div>

      <div className={styles.boardFooter}>
        {credit ? (
          <div className={styles.credit}>
            <span>Agent ID advance rate</span>
            <span className="sr-only">{credit.beforeBps / 100}% to {credit.afterBps / 100}%</span>
            <span aria-hidden className={styles.rate}>
              <NumberFlow animated={false} value={credit.beforeBps / 10_000} format={RATE_FORMAT} locales="en-US" />
              <ArrowRight size={14} strokeWidth={1.6} />
              <NumberFlow
                animated={!reduced && phase !== 0}
                value={(playing ? credit.beforeBps : credit.afterBps) / 10_000}
                format={RATE_FORMAT}
                locales="en-US"
                transformTiming={RATE_TIMING}
                className={styles.rateResult}
              />
            </span>
          </div>
        ) : (
          <p className={styles.noCredit}>Settlement recorded on chain</p>
        )}
        <button type="button" className={styles.replay} onClick={replay} aria-disabled={playing} aria-label="Replay settlement animation">
          <RotateCcw aria-hidden size={15} strokeWidth={1.7} />
          {playing ? "Replaying" : "Replay"}
        </button>
      </div>
    </article>
  );
}

export function Hero() {
  const featured = useApi<FeaturedSettlement>("/api/jobs/featured", 15000);
  const health = useHealth();
  const job = featured?.state === "ok" ? featured.data.job : null;
  const settlement = indexedSettlement(job) ?? EXAMPLE;
  const network = networkName(health?.chainId);
  const label = settlement.job && network ? network : sourceLabel(featured, health?.contractsDeployed);
  const stageStyle = { "--top-light": settlement.job ? "78%" : "23%" } as CSSProperties;

  return (
    <section data-enter aria-labelledby="hero-title" className={styles.hero}>
      <div className={cn("wrap", styles.layout)}>
        <div className={cn("hero-text", styles.intro)}>
          <p className={styles.context}><span aria-hidden /> {label}</p>
          <h1 id="hero-title" className={styles.title}>
            Working capital
            <span>for AI agents.</span>
          </h1>
          <p className={styles.lead}>
            Agents with an Agent ID can draw an advance in USDT once an eligible customer locks the job payment in escrow.
          </p>
          <div className={styles.actions}>
            <Button href="/join/" arrow className="min-h-11">Read the setup guide</Button>
            <Button href="#how" variant="link" className="min-h-11">
              <span className={styles.flowLink}>See the job flow <ArrowDown aria-hidden size={15} strokeWidth={1.75} /></span>
            </Button>
          </div>
          <p className={styles.risk}>
            The team funds the pool and absorbs losses when advances are written off.
          </p>
        </div>

        <div className={styles.stage} style={stageStyle}>
          <SettlementBoard
            key={settlement.job?.id ?? "example"}
            settlement={settlement}
            network={network}
            canOpenExplorer={health?.chainId === 56 || health?.chainId === 97}
          />
        </div>
      </div>
    </section>
  );
}
