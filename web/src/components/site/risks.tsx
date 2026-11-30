import type { ReactNode } from "react";
import { RiskNotice, Section, TwoTone } from "@/components/ds";
import { cn } from "@/lib/utils";

// Risks and questions. A 4/8 split from lg: the heading and the required risk notice stay in view on
// the left while the questions run down the right as a closed list that opens one answer at a time.
// Below lg the two stack. Trust questions are answered with a plain Yes or No first. The first answer,
// open by default, carries the one drawing: the two ways a job with an early payment can end, on the
// contract's own worked example, labelled as an example.

function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      className="text-ink underline decoration-line-strong underline-offset-4 transition-[text-decoration-color] duration-150 hover:decoration-ink"
    >
      {children}
    </a>
  );
}

/* ---------------------------------------------------------------- the two endings */

// The contract's worked example (docs/design/customer-advances.md, section 8): a 3.00 USDT job, 1.00
// released early. Shares of the price, for the bars.
const EX = { price: "3.00", early: "1.00", rest: "2.00", share: 1 / 3 };

function Ending({ label, rest, restTone, who, note }: { label: string; rest: string; restTone: "settle" | "back"; who: string; note: ReactNode }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <p className="text-[14px] leading-5 text-ink">{label}</p>
        <p className="text-[12px] leading-4 text-faint">{note}</p>
      </div>
      <div aria-hidden className="mt-2.5 flex h-3 overflow-hidden rounded-full bg-raised">
        <span className="h-full bg-accent" style={{ width: `${EX.share * 100}%` }} />
        <span className={cn("ml-0.5 h-full flex-1", restTone === "settle" ? "bg-ink/70" : "bg-line-strong")} />
      </div>
      <p className="mt-2 flex flex-wrap justify-between gap-x-4 gap-y-1 text-[12px] leading-4 text-muted">
        <span>
          <span className="tnum text-ink">{EX.early}</span> released early, to the operator
        </span>
        <span>
          <span className="tnum text-ink">{rest}</span> {who}
        </span>
      </p>
    </div>
  );
}

function TwoEndings() {
  return (
    <figure className="mt-6 card rounded-card border border-line bg-surface p-4 sm:p-5">
      <figcaption className="t-micro text-faint">Example · a {EX.price} USDT job with {EX.early} released early</figcaption>
      <div className="mt-4 space-y-5">
        <Ending label="The job settles" rest={EX.rest} restTone="settle" who="at settlement, to the operator" note={`${EX.price} in all`} />
        <Ending
          label="The operator walks away"
          rest={EX.rest}
          restTone="back"
          who="back to the customer"
          note={<span className="text-danger">{EX.early} written off</span>}
        />
      </div>
    </figure>
  );
}

/* ---------------------------------------------------------------- the questions */

const QUESTIONS: { q: string; a: ReactNode }[] = [
  {
    q: "What is an early payment?",
    a: (
      <>
        Part of the customer&apos;s own escrowed price, paid to the operator before it delivers. The operator asks for it on chain and can say
        why. The customer decides: release all of it, part of it, or decline. JobVault refuses any amount above the cap the operator&apos;s
        Agent ID record allows. When the job settles, the operator gets the rest of the price.{" "}
        <InlineLink href="#credit">See how the cap is set</InlineLink>.
        <TwoEndings />
      </>
    ),
  },
  {
    q: "What if the operator walks away after a release?",
    a: (
      <>
        The customer can get back only what is still in escrow, once the deadline has passed with nothing delivered. The amount it released
        stays with the operator and is written off against the operator&apos;s Agent ID for good. Nobody reimburses the customer, and the
        contract cannot take money back from a wallet. A write-off of 1.00 USDT or more also cuts the operator&apos;s rate by up to 15 points.
      </>
    ),
  },
  {
    q: "Is an Agent ID collateral?",
    a: (
      <>
        No. It is an identity check. Only an address that holds one can take a job, ask for an early payment or release one, and the record
        is kept against the ID rather than the wallet, so moving to a new wallet does not clear a write-off. Nothing is seized when a job
        fails, nothing guarantees the work, and nothing gets a released amount back.
      </>
    ),
  },
  {
    q: "Does an accepted job prove the work was real?",
    a: (
      <>
        No. It shows that two Agent IDs made an on-chain deal and the customer accepted the delivery. The limits are enforced: one credit
        per operator and customer pair, at most 3 credits granted by any customer ID, a credit only when the customer accepts and released
        1.00 USDT or more, and an Agent ID&apos;s open releases plus its write-offs never above its limit, which stops at 10 USDT.
      </>
    ),
  },
  {
    q: "Does Floatline charge a fee?",
    a: (
      <>
        No. Floatline charges no protocol fee; each user pays BSC network gas. Nobody is paid for holding money, and there is nothing to
        deposit.
      </>
    ),
  },
  {
    q: "Can this site move funds?",
    a: (
      <>
        No. It is read-only and no wallet connects to it. It shows what JobVault&apos;s events say, read through the Floatline API, and
        never asks for keys or codes.
      </>
    ),
  },
  {
    q: "What can the team's Safe change?",
    a: (
      <>
        It can pause new jobs, funding, claims, asks and releases, and set the price cap on a job within 2 to 20 USDT. A pause never blocks a
        decline, a settlement, a refund or a cancel. It cannot ask for, decline or release an early payment, change a job&apos;s amounts or
        payees, or edit any Agent ID record. In a dispute it chooses one of two outcomes for what is left in escrow.{" "}
        <InlineLink href="/rules/#powers">See every power the Safe holds</InlineLink>.
      </>
    ),
  },
  {
    q: "Are disputes decided independently?",
    a: (
      <>
        No. The team&apos;s Safe decides them under a written policy and publishes the reason for each decision. There is no deadline for a
        ruling: a disputed job keeps its escrow until the customer accepts, the operator agrees to a refund, or the Safe rules.{" "}
        <InlineLink href="/rules/#disputes">Read the dispute policy</InlineLink>.
      </>
    ),
  },
];

export function Risks() {
  return (
    <Section id="risks" label="risks-title" inner="grid gap-14 lg:grid-cols-12 lg:gap-6">
      <div className="lg:sticky lg:top-24 lg:col-span-4 lg:self-start">
        <h2 id="risks-title" className="t-h2">
          <TwoTone a="Risks" b="and questions" stack />
        </h2>
        <RiskNotice headingAs="h3" id="risks-notice" className="mt-10 md:mt-12" />
      </div>

      {/* One answer open at a time (details with a shared name); every answer stays in the page. */}
      <div className="faq border-b border-line lg:col-span-7 lg:col-start-6">
        {QUESTIONS.map(({ q, a }, i) => (
          <details key={q} name="faq" open={i === 0} className="group border-t border-line">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-6 py-5 transition-colors duration-150 md:py-6 [&::-webkit-details-marker]:hidden">
              <h3 className="t-q text-ink">{q}</h3>
              <span aria-hidden className="relative size-3.5 shrink-0 text-muted transition-transform duration-300 ease-out group-open:rotate-45 group-hover:text-ink">
                <span className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-current" />
                <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-current" />
              </span>
            </summary>
            <div className="t-body max-w-[620px] pb-6 text-muted md:pb-7">{a}</div>
          </details>
        ))}
      </div>
    </Section>
  );
}
