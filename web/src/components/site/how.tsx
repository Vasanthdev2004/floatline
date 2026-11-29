"use client";

import { ArrowRight, LockKeyhole, UserRound, Wallet, Landmark, type LucideIcon } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useId, useState } from "react";
import { buttonClass, Dot, Hash, Micro, Money, Section, SplitHeader, useHealth } from "@/components/ds";
import type { Amount, Job, JobDetail, JobsList, Party, Pool } from "@/lib/api";
import { amountFromWei, networkName, short, useApi, whenParts } from "@/lib/api";
import styles from "./how.module.css";

const WEI = 10n ** 18n;
const MIN_CREDIT = amountFromWei(WEI);
const PAIR_CREDIT_CAP = 1;
const EXPLORER_CHAINS = new Set([56, 97]);

const PHASES = [
  { id: "escrow", title: "Lock in escrow", route: "Customer to JobVault" },
  { id: "advance", title: "Draw an advance", route: "FloatPool to operator" },
  { id: "settle", title: "Settle the job", route: "JobVault to pool and operator" },
] as const;

type Phase = (typeof PHASES)[number]["id"];
type Step = { tx: string; url: string | null; at?: string } | null;
type Story = {
  price: Amount;
  customer: Party | null;
  operator: Party | null;
  rateBps: number;
  principal: Amount;
  fee: Amount;
  repaid: Amount;
  net: Amount;
  credit: "earned" | "small" | "pair";
  steps: Record<Phase, Step>;
};

type Settled = Job & {
  advance: { status: string; principal: Amount; fee: Amount; rateBps: number };
  settlement: NonNullable<Job["settlement"]>;
};

const big = (a: Amount | null | undefined) => {
  try {
    return a ? BigInt(a.wei) : null;
  } catch {
    return null;
  }
};

const isSettledWithAdvance = (j: Job): j is Settled =>
  j.advance.status === "Repaid" && "principal" in j.advance && !!j.settlement?.acceptedByCustomer;

const atFullRate = (j: Settled) => {
  const price = big(j.price);
  const principal = big(j.advance.principal);
  return price != null && principal != null && (price * BigInt(j.advance.rateBps)) / 10000n === principal;
};

function pick(jobs: Job[]): Settled | null {
  const settled = jobs.filter(isSettledWithAdvance);
  return (
    settled.find((j) => j.settlement.creditEarned && atFullRate(j)) ??
    settled.find((j) => j.settlement.creditEarned) ??
    settled[0] ??
    null
  );
}

function fromChain(job: Settled, detail: JobDetail | null, links: boolean, minimumCredit: Amount): Story {
  const principal = big(job.advance.principal);
  const url = (value: string | null | undefined) => (links && value ? value : null);
  const step = (name: string): Step => {
    const event = detail?.timeline.find((item) => item.event === name);
    return event ? { tx: event.tx, url: url(event.txUrl), at: event.at } : null;
  };
  const receipt = detail?.receipt?.kind === "settlement" ? detail.receipt : null;
  const tx = receipt?.tx ?? job.endedTx;
  return {
    price: job.price,
    customer: job.customer ?? null,
    operator: job.operator ?? null,
    rateBps: job.advance.rateBps,
    principal: job.advance.principal,
    fee: job.advance.fee,
    repaid: receipt?.transfers.find((t) => t.toLabel === "FloatPool")?.amount ?? job.settlement.poolRepaid,
    net: receipt?.transfers.find((t) => t.toLabel === "Operator")?.amount ?? job.settlement.operatorNet,
    credit: job.settlement.creditEarned ? "earned" : principal != null && principal < (big(minimumCredit) ?? WEI) ? "small" : "pair",
    steps: {
      escrow: step("JobFunded"),
      advance: step("AdvanceIssued"),
      settle: tx ? { tx, url: url(receipt?.txUrl ?? job.endedTxUrl), at: receipt?.at ?? job.endedAt ?? undefined } : null,
    },
  };
}

// The documented worked example uses the starting rate of 50% and a 2% fee.
const PRICE = 3n * WEI;
const PRINCIPAL = PRICE / 2n;
const FEE = (PRINCIPAL * 2n) / 100n;
const EXAMPLE: Story = {
  price: amountFromWei(PRICE),
  customer: null,
  operator: null,
  rateBps: 5000,
  principal: amountFromWei(PRINCIPAL),
  fee: amountFromWei(FEE),
  repaid: amountFromWei(PRINCIPAL + FEE),
  net: amountFromWei(PRICE - PRINCIPAL - FEE),
  credit: "earned",
  steps: { escrow: null, advance: null, settle: null },
};

const ROUTES = [
  { id: "escrow", phase: "escrow", d: "M240 130 H760", tone: "ink", delay: 0 },
  { id: "advance", phase: "advance", d: "M240 390 H760", tone: "pool", delay: 0 },
  { id: "repay", phase: "settle", d: "M760 130 V219 Q760 260 719 260 H281 Q240 260 240 301 V390", tone: "pool", delay: 0 },
  { id: "pay", phase: "settle", d: "M760 130 V390", tone: "ink", delay: 0.24 },
] as const;

function Node({
  corner, title, subtitle, icon: Icon, amount, active, pool, order,
}: {
  corner: "customer" | "vault" | "pool" | "operator";
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  amount?: Amount;
  active?: boolean;
  pool?: boolean;
  order?: number;
}) {
  return (
    <div className={styles.node} data-corner={corner} data-active={active || undefined} data-pool={pool || undefined}>
      <div className={styles.nodeHeader}>
        <Icon size={15} strokeWidth={1.65} className={styles.nodeIcon} />
        <span>{title}</span>
        {order ? <span className={styles.order}>{order}</span> : null}
      </div>
      {amount ? <Money a={amount} size="md" tone={pool ? "accent" : "ink"} className={styles.value} /> : null}
      {subtitle ? <span className={styles.nodeNote} title={subtitle}>{subtitle}</span> : null}
    </div>
  );
}

function RouteMap({ story, phase, play }: { story: Story; phase: Phase; play: boolean }) {
  const reducedMotion = useReducedMotion();
  const animated = play && !reducedMotion;
  const settling = phase === "settle";
  return (
    <div className={styles.map} data-visual aria-hidden="true">
      <svg className={styles.paths} viewBox="0 0 1000 520" preserveAspectRatio="none" focusable="false">
        {ROUTES.map(({ id, d }) => <path key={id} className={styles.trace} d={d} />)}
        {ROUTES.filter((route) => route.phase === phase).map(({ id, d, tone, delay }) => (
          <motion.path
            key={id}
            className={styles.activeTrace}
            data-tone={tone}
            d={d}
            initial={animated ? { pathLength: 0 } : false}
            animate={{ pathLength: 1 }}
            transition={{ duration: animated ? 0.36 : 0, delay: animated ? delay : 0, ease: [0.22, 1, 0.36, 1] }}
          />
        ))}
      </svg>
      <Node corner="customer" title="Customer" icon={UserRound} subtitle={story.customer?.agentId ?? undefined} active={phase === "escrow"} />
      <Node
        corner="vault"
        title="JobVault"
        icon={LockKeyhole}
        amount={story.price}
        subtitle={settling ? "Released at settlement" : "Held in escrow"}
        active={phase !== "advance"}
      />
      <Node
        corner="pool"
        title="FloatPool"
        icon={Landmark}
        amount={settling ? story.repaid : phase === "advance" ? story.principal : undefined}
        subtitle={settling ? "Repaid first" : phase === "advance" ? "Advance issued" : "Team-funded pool"}
        active={phase !== "escrow"}
        pool
        order={settling ? 1 : undefined}
      />
      <Node
        corner="operator"
        title="Operator"
        icon={Wallet}
        amount={settling ? story.net : phase === "advance" ? story.principal : undefined}
        subtitle={settling ? "Paid the remainder" : story.operator?.agentId ?? undefined}
        active={phase !== "escrow"}
        order={settling ? 2 : undefined}
      />
    </div>
  );
}

function PhaseCopy({ story, phase, minCredit, pairCap }: { story: Story; phase: Phase; minCredit: Amount; pairCap: number }) {
  if (phase === "escrow") {
    return <p>The customer locks <Money a={story.price} /> in JobVault until the job settles or is refunded.</p>;
  }
  if (phase === "advance") {
    return <p>FloatPool sends the operator <Money a={story.principal} tone="accent" />. The advance rate is {(story.rateBps / 100).toLocaleString("en-US")}%, and the full job payment stays in escrow.</p>;
  }
  const credit =
    story.credit === "earned"
      ? "The operator’s Agent ID earns credit for this repayment."
      : story.credit === "small"
        ? `Advances under ${minCredit.usdt} USDT don’t earn credit.`
        : `This operator and customer have reached their ${pairCap === 1 ? "one-repayment credit limit" : `${pairCap}-repayment credit limit`}.`;
  return (
    <>
      <p>One transaction sends <Money a={story.repaid} tone="accent" /> to the pool first, including a <Money a={story.fee} /> fee, then pays the operator <Money a={story.net} />.</p>
      <p className={styles.credit}>{credit}</p>
    </>
  );
}

export function HowItWorks() {
  const sectionId = useId();
  const health = useHealth();
  const list = useApi<JobsList>("/api/jobs?status=accepted&limit=20");
  const pool = useApi<Pool>("/api/pool");
  const [selection, setSelection] = useState<{ phase: Phase; touched: boolean }>({ phase: "escrow", touched: false });

  const job = list?.state === "ok" ? pick(list.data.jobs) : null;
  const detail = useApi<JobDetail>(job ? `/api/jobs/${job.jobId}` : null);
  const terms = pool?.state === "ok" ? pool.data.floatPool.perId : null;
  const minCredit = terms?.minCreditPrincipal ?? MIN_CREDIT;
  const pairCap = terms?.pairCreditCap ?? PAIR_CREDIT_CAP;
  const links = !!health && EXPLORER_CHAINS.has(health.chainId);
  const story = job ? fromChain(job, detail?.state === "ok" ? detail.data : null, links, minCredit) : EXAMPLE;
  const phase = selection.phase;
  const step = story.steps[phase];
  const time = whenParts(step?.at);

  return (
    <Section id="how" label="how-title" className={styles.section}>
      <SplitHeader
        id="how-title"
        title={<>From escrow<br />to payout.</>}
        lead={
          <>
            <p>The customer secures the job payment. The pool funds the work. Acceptance settles both in one transaction.</p>
            <a href="/join/" className={buttonClass("link", "sm", "mt-3 inline-flex min-h-11 items-center gap-2")}>
              Read the operator guide <ArrowRight aria-hidden size={15} />
            </a>
          </>
        }
      />

      <div className={styles.board}>
        <div className={styles.source}>
          <Micro className={styles.sourceLabel}>
            <Dot tone={job ? "good" : "open"} />
            {job ? networkName(health?.chainId) || "Contract events" : "Worked example"}
            {job ? <span className={styles.sourceId}>{short(job.jobId)}</span> : null}
          </Micro>
          {job ? <a href={`/job/?id=${job.jobId}#breakdown`} className={buttonClass("link", "sm", styles.sourceLink)}>View job <ArrowRight aria-hidden size={15} /></a> : null}
        </div>
        <div className={styles.console}>
          <fieldset className={styles.selector}>
            <legend className="sr-only">Choose a job stage</legend>
            {PHASES.map(({ id, title, route }, index) => (
              <label key={id} className={styles.tab} data-selected={phase === id || undefined}>
                <input
                  className="sr-only"
                  type="radio"
                  name={`${sectionId}-phase`}
                  value={id}
                  checked={phase === id}
                  onChange={() => setSelection({ phase: id, touched: true })}
                  aria-controls={`${sectionId}-details`}
                />
                <span className={styles.number} aria-hidden="true">0{index + 1}</span>
                <span className={styles.tabText}>
                  <span className={styles.tabTitle}>{title}</span>
                  <span className={styles.tabRoute}>{route}</span>
                </span>
                <ArrowRight className={styles.tabArrow} aria-hidden size={16} />
              </label>
            ))}
          </fieldset>
          <div className={styles.visual}>
            <RouteMap story={story} phase={phase} play={selection.touched} />
            <div id={`${sectionId}-details`} className={styles.details} aria-live="polite" aria-atomic="true">
              <PhaseCopy story={story} phase={phase} minCredit={minCredit} pairCap={pairCap} />
              {step ? (
                <div className={styles.evidence}>
                  <Hash value={step.tx} href={step.url} label="transaction hash" />
                  {time ? <span>{time.day}, {time.time}</span> : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    </Section>
  );
}
