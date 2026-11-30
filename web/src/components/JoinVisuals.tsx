"use client";

import type { ReactNode } from "react";
import { Check, ChevronRight, TriangleAlert } from "lucide-react";
import { Copy, Money } from "@/components/ds";
import { useSetupChainId } from "@/components/JoinLive";
import { networkName, short, useApi, type Catalog, type Rules } from "@/lib/api";
import { cn } from "@/lib/utils";

// The pictures of /join: what the visitor will actually see while following the guide. One large
// example session (an agent previewing a transaction, waiting for a yes, then sending it), a terminal
// frame for every "in your agent" step and a phone frame for every "on your phone" step. All of it is
// live HTML in the page's own type and tokens. The phone frames are plain-word sketches of the screen
// a step describes: no logo, no copied interface.

/* ---------------------------------------------------------------- shared frame */

/** The lit tile a frame sits on: one hairline, a quiet dot ground. */
export function Stage({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "relative card rounded-frame border border-line bg-surface/50 flow-stage",
        className,
      )}
    >
      {children}
    </div>
  );
}

const WINDOW = "overflow-hidden card rounded-card border border-line-strong bg-surface shadow-[var(--shadow-frame)]";

/* ---------------------------------------------------------------- terminal */

export type TermLine =
  /** A shell command, copied as written. */
  | { kind: "cmd"; text: string; display?: ReactNode; copyLabel?: string }
  /** A line the visitor says to their agent. */
  | { kind: "say"; text: string; display?: ReactNode; copyLabel?: string }
  /** What to expect next, in plain words. Not copied. */
  | { kind: "note"; text: ReactNode };

/**
 * A terminal or agent window: every command or prompt on its own line with its own copy button, and
 * faint notes that say what to expect. A line never wraps; the row scrolls sideways instead and takes
 * keyboard focus so its end can be reached.
 */
export function Terminal({ title, where, lines, className }: { title: string; where?: ReactNode; lines: TermLine[]; className?: string }) {
  return (
    <figure className={cn(WINDOW, "min-w-0 shadow-none", className)}>
      <figcaption className="flex h-10 items-center justify-between gap-3 border-b border-line px-4">
        <span className="t-micro text-faint">{title}</span>
        {where ? <span className="t-mono truncate text-[12px] text-faint">{where}</span> : null}
      </figcaption>
      <ul className="py-1.5">
        {lines.map((l, i) =>
          l.kind === "note" ? (
            <li key={i} className="t-mono flex gap-3 px-4 py-1.5 text-[12px] text-faint">
              <span aria-hidden className="w-3 shrink-0 text-center">
                #
              </span>
              <span className="min-w-0 font-sans text-[13px] leading-5">{l.text}</span>
            </li>
          ) : (
            <li key={i} className="flex items-center gap-3 pl-4 pr-1.5">
              <span aria-hidden className={cn("t-mono w-3 shrink-0 text-center", l.kind === "cmd" ? "text-faint" : "text-ink")}>
                {l.kind === "cmd" ? "$" : "›"}
              </span>
              <span className="sr-only">{l.kind === "cmd" ? "Command:" : "Say to your agent:"}</span>
              <pre tabIndex={0} role="group" aria-label={l.kind === "cmd" ? "Command" : "Prompt for your agent"} className="t-mono min-w-0 flex-1 overflow-x-auto whitespace-pre py-2.5 text-ink">
                <code>{l.display ?? l.text}</code>
              </pre>
              <span aria-hidden className="t-micro hidden shrink-0 text-faint sm:block">
                {l.kind === "cmd" ? "Run" : "Say"}
              </span>
              <Copy text={l.text} label={l.copyLabel ?? (l.kind === "cmd" ? "Copy the command" : "Copy the prompt")} />
            </li>
          ),
        )}
      </ul>
    </figure>
  );
}

/* ---------------------------------------------------------------- phone */

/**
 * The top of a phone, cut off by the tile it sits in (the Stage crops it): a sketch of one screen in
 * plain words. `title` is the screen's name as the step's text gives it.
 */
export function Phone({ title, crumb, children, className }: { title: string; crumb?: string; children: ReactNode; className?: string }) {
  return (
    <div className={cn("relative mx-auto w-[212px] max-w-full", className)}>
      <div className="overflow-hidden rounded-t-[30px] border border-b-0 border-line-strong bg-bg px-2.5 pt-2.5 shadow-[var(--shadow-frame)]">
        <div className="min-h-[214px] rounded-t-[21px] border border-b-0 border-line bg-surface px-3 pb-4 pt-2.5">
          <div aria-hidden className="mx-auto h-1.5 w-12 rounded-full bg-raised-2" />
          {crumb ? <p className="t-micro mt-3 truncate text-faint">{crumb}</p> : null}
          <p className={cn("text-[14px] font-medium leading-5 text-ink", crumb ? "mt-1" : "mt-3")}>{title}</p>
          <div className="mt-3 space-y-2">{children}</div>
        </div>
      </div>
    </div>
  );
}

function PhoneRow({ label, children, strong }: { label: ReactNode; children?: ReactNode; strong?: boolean }) {
  return (
    <div className={cn("flex min-h-9 items-center justify-between gap-2 rounded-ctl border border-line px-2.5 py-1.5", strong ? "bg-raised" : "bg-bg/40")}>
      <span className={cn("shrink-0 whitespace-nowrap text-[12px] leading-4", strong ? "text-ink" : "text-muted")}>{label}</span>
      {children}
    </div>
  );
}

function Tick({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-4 text-good">
      <Check aria-hidden strokeWidth={2.25} className="size-3" />
      {children}
    </span>
  );
}

/** Step 1: the Agentic Wallet with an Agent ID claimed. */
export function PhoneAgentId() {
  return (
    <Phone title="Agentic Wallet">
      <PhoneRow label="Wallet">
        <Tick>Created</Tick>
      </PhoneRow>
      <PhoneRow label="Agent ID" strong>
        <Tick>Claimed</Tick>
      </PhoneRow>
      <p className="px-0.5 text-[11px] leading-4 text-faint">One per user. It cannot be transferred.</p>
    </Phone>
  );
}

/** Step 3: Settings, with Developer Mode switched on after the risk warning. */
export function PhoneDevMode() {
  return (
    <Phone title="Settings" crumb="Agentic Wallet">
      <PhoneRow label="Developer Mode" strong>
        <span role="img" aria-label="On" className="flex h-[18px] w-8 shrink-0 items-center justify-end rounded-full bg-good px-0.5">
          <span className="size-3.5 rounded-full bg-ink" />
        </span>
      </PhoneRow>
      <PhoneRow label="Risk warning">
        <Tick>Confirmed</Tick>
      </PhoneRow>
      <p className="px-0.5 text-[11px] leading-4 text-faint">You approve the change with a signature.</p>
    </Phone>
  );
}

/** Step 7 (only to buy datasets): the new address book entry, with the merchant address and network the API gives. */
export function PhoneAddressBook() {
  const got = useApi<Catalog>("/catalog");
  const ok = got?.state === "ok" && got.data.payTo ? got.data : null;
  const network = ok ? networkName(ok.chainId) : "";
  const isDemo = Boolean(network) && ok?.chainId !== 56;
  return (
    <Phone title="Address Book" crumb={isDemo ? "Demo entry" : "Wallet · Settings"}>
      <PhoneRow label="Name">
        <span className="truncate text-[12px] leading-4 text-ink">Floatline data</span>
      </PhoneRow>
      <PhoneRow label="Address" strong>
        {ok ? (
          <span className="t-mono truncate text-[12px] leading-4 text-ink">{short(ok.payTo)}</span>
        ) : (
          <span className="truncate text-[12px] leading-4 text-faint">See step details</span>
        )}
      </PhoneRow>
      <PhoneRow label="Network">
        <span className="truncate text-[12px] leading-4 text-ink">{network || "As shown below"}</span>
      </PhoneRow>
    </Phone>
  );
}

/* ---------------------------------------------------------------- the example session */

// The contract's own worked example: a 3.00 USDT job and an operator at the starting rate of 50%, so
// the most it can ask for is 1.50. The same numbers the home page uses when it has no live job to show.
const EX = { job: "0x7c1e…a4f2", price: "3.00", cap: "1.50", rate: "50%" };

const BADGE = "t-mono grid size-5 shrink-0 place-items-center rounded-full bg-raised-2 text-[11px] text-ink";

function You({ children }: { children: ReactNode }) {
  return (
    <div className="flex justify-end">
      <p className="max-w-[85%] rounded-card rounded-br-[4px] bg-raised px-3.5 py-2 text-[14px] leading-5 text-ink">
        <span className="sr-only">You: </span>
        {children}
      </p>
    </div>
  );
}

/** A command the agent runs, shown the way the skill writes it. */
function Ran({ children }: { children: ReactNode }) {
  return (
    <p className="t-mono flex gap-2.5 overflow-hidden text-[12px] leading-5 text-faint">
      <span aria-hidden>$</span>
      <span className="sr-only">The agent runs: </span>
      <span className="min-w-0 truncate">{children}</span>
    </p>
  );
}

function Said({ children }: { children: ReactNode }) {
  return (
    <p className="max-w-[560px] text-[14px] leading-[22px] text-muted">
      <span className="sr-only">Agent: </span>
      {children}
    </p>
  );
}

/** One of the three marked parts: the number in the gutter from sm up, a labelled chip on phones. */
function Part({ n, word, children }: { n: number; word: string; children: ReactNode }) {
  return (
    <div className="relative sm:pl-10">
      <div className="mb-3 flex items-center gap-2 sm:absolute sm:left-0 sm:top-0 sm:mb-0">
        <span aria-hidden className={BADGE}>
          {n}
        </span>
        <span className="t-micro text-muted sm:sr-only">{word}</span>
      </div>
      <div className="space-y-3">{children}</div>
    </div>
  );
}

function Field({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="grid gap-x-4 gap-y-0.5 px-3.5 py-2.5 sm:grid-cols-[104px_minmax(0,1fr)]">
      <dt className="text-[12px] leading-5 text-faint">{k}</dt>
      <dd className="min-w-0 text-[13px] leading-5 text-ink">{children}</dd>
    </div>
  );
}

function State({ code, children, wait }: { code: string; children: ReactNode; wait?: boolean }) {
  return (
    <li className="flex items-start gap-2.5">
      <span
        aria-hidden
        className={cn("mt-[3px] grid size-3.5 shrink-0 place-items-center rounded-full", wait ? "border border-faint" : "bg-good text-bg")}
      >
        {wait ? null : <Check strokeWidth={3} className="size-2.5" />}
      </span>
      <span className="min-w-0 text-[13px] leading-5 text-muted">
        <span className="t-mono mr-2 text-[11px] text-faint">{code}</span>
        {children}
      </span>
    </li>
  );
}

/** The approval the wallet may ask for, on the phone: named in the Execute step, sketched in plain words. */
function PhoneApproval({ className }: { className?: string }) {
  return (
    <div className={cn("w-[204px] rounded-[22px] border border-line-strong bg-bg p-2 shadow-[var(--shadow-frame)]", className)}>
      <div className="rounded-[15px] border border-line bg-surface px-3 pb-3 pt-2.5">
        <div aria-hidden className="mx-auto h-1.5 w-10 rounded-full bg-raised-2" />
        <p className="t-micro mt-3 text-faint">On your phone</p>
        <p className="mt-1 text-[13px] font-medium leading-5 text-ink">Approve this transaction?</p>
        <dl className="mt-2.5 space-y-1 text-[11px] leading-4">
          <div className="flex justify-between gap-2">
            <dt className="text-faint">To</dt>
            <dd className="text-ink">JobVault</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-faint">Call</dt>
            <dd className="t-mono text-[11px] text-ink">requestAdvance</dd>
          </div>
        </dl>
        <div aria-hidden className="mt-3 grid grid-cols-2 gap-1.5 text-center text-[11px] font-medium leading-7">
          <span className="rounded-ctl border border-line text-muted">Reject</span>
          <span className="rounded-ctl bg-ink text-bg">Approve</span>
        </div>
      </div>
    </div>
  );
}

/**
 * The example session: asking the customer for part of the price early. It follows the skill's own
 * pattern step for step: a quote and its warning, the wallet's preview, a clear yes, and only then
 * the send. The ask moves no money; the customer answers it later. The JobVault address is the real
 * one when the API gives it.
 */
export function SessionVisual() {
  const chainId = useSetupChainId();
  const got = useApi<Rules>("/api/rules");
  const vault = chainId && got?.state === "ok" ? got.data.jobVault.address : null;
  return (
    <Stage className="p-3 sm:p-6 lg:p-8 lg:pb-12">
      <figure aria-label="Example session: an agent asks the customer for part of the price early, step by step" className={cn(WINDOW, "relative")}>
        <figcaption className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-line px-4 py-2 sm:px-5">
          <span className="t-micro text-muted">
            Example session
          </span>
          <span className="t-small text-faint">Your agent, with the Floatline skill</span>
        </figcaption>

        <div className="space-y-6 px-4 py-5 sm:px-5 sm:py-6">
          <div className="space-y-3 sm:pl-10">
            <You>Ask for part of the price early on Floatline job {EX.job}</You>
            <Ran>node scripts/floatline.mjs quote --job {EX.job}</Ran>
            <Said>
              You can ask for up to <Money value={EX.cap} tone="accent" /> of this <Money value={EX.price} /> job, bound by your rate of{" "}
              {EX.rate}. You have 3 asks. The customer decides: release all, part or none. Whatever it releases now is not paid again at
              settlement. How much do you want to ask for?
            </Said>
            <You>{EX.cap}</You>
            <p className="flex max-w-[560px] gap-2.5 rounded-ctl border border-line bg-raised/50 px-3.5 py-2.5 text-[13px] leading-5 text-muted">
              <TriangleAlert aria-hidden strokeWidth={1.75} className="mt-0.5 size-4 shrink-0 text-danger" />
              <span>
                If you do not deliver before the deadline, the customer can refund what is left in escrow, and{" "}
                <span className="text-ink">what it released is written off against your Agent ID for good</span>. A write-off of 1 USDT or
                more also cuts your rate by 15 points.
              </span>
            </p>
          </div>

          <Part n={1} word="Preview">
            <Ran>node scripts/floatline.mjs calldata requestAdvance --job {EX.job} --amount {EX.cap} --from ME</Ran>
            <Ran>baw contract-call preview --binanceChainId {chainId ?? "<chain ID>"} --to {vault ? short(vault) : "<JobVault>"} --value 0 --inputData 0x…</Ran>
            <dl className="max-w-[560px] divide-y divide-line rounded-ctl border border-line bg-bg/60">
              <Field k="What it does">
                Asks the customer of job {EX.job} to release <Money value={EX.cap} /> of its price now. No money moves.
              </Field>
              <Field k="Contract">
                JobVault
                {vault ? <span className="t-mono mt-0.5 block break-all text-[12px] text-muted">{vault}</span> : null}
              </Field>
              <Field k="Function">
                <span className="t-mono break-words text-[12px]">requestAdvance(bytes32 jobId, uint256 amount, bytes32 noteHash)</span>
              </Field>
              <Field k="Value sent">0 BNB</Field>
              <Field k="Wallet risks">None reported for this call</Field>
            </dl>
            <Said>
              <span className="text-ink">Send this transaction?</span> Only a clear yes counts, and one yes covers one transaction.
            </Said>
          </Part>

          <Part n={2} word="Confirm">
            <You>yes</You>
          </Part>

          <Part n={3} word="Execute">
            <Ran>baw contract-call execute --requestId …</Ran>
            <ul className="space-y-1.5 lg:max-w-[calc(100%-216px)]">
              <State code="PENDING_CONFIRMATION">Approve it in the Binance app on your phone.</State>
              <State code="BROADCASTED">Submitted. That is not confirmed yet.</State>
              <State code="confirmed">Ask #1 is on chain. No money has moved; the customer answers next.</State>
            </ul>
          </Part>
        </div>
      </figure>

      {/* The phone approval, laid over the window's corner from lg up; under it on smaller screens. */}
      <PhoneApproval className="mx-auto mt-4 lg:absolute lg:bottom-5 lg:right-5 lg:mt-0" />
    </Stage>
  );
}

/* ---------------------------------------------------------------- the three words */

/**
 * Preview, confirm, execute, as a numbered row over the session: the same three numbers mark the
 * matching parts of the session below.
 */
export function Pattern({ steps }: { steps: [string, string][] }) {
  return (
    <ol className="grid gap-x-6 gap-y-5 sm:grid-cols-3">
      {steps.map(([word, text], i) => (
        <li key={word} className="relative">
          <div className="flex items-center gap-3">
            <span aria-hidden className={BADGE}>
              {i + 1}
            </span>
            <span aria-hidden className="h-px flex-1 bg-line" />
            {i < steps.length - 1 ? <ChevronRight aria-hidden strokeWidth={1.5} className="-ml-2 hidden size-3.5 text-faint sm:block" /> : null}
          </div>
          <p className="t-body mt-3 text-ink">{word}</p>
          <p className="t-small mt-1 text-muted">{text}</p>
        </li>
      ))}
    </ol>
  );
}
