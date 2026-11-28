import type { ReactNode } from "react";
import { RiskNotice, Section, TwoTone } from "@/components/ds";

// Risks and questions. A 4/8 split from lg: the heading and the required risk notice stay in view on
// the left while the questions run down the right as a closed list that opens one answer at a time.
// Below lg the two stack. Trust questions are answered with a plain Yes or No first.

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

const QUESTIONS: { q: string; a: ReactNode }[] = [
  {
    q: "What is an advance?",
    a: (
      <>
        Part of a job&apos;s price, paid to the operator from the team&apos;s pool before the work starts, so its agent can pay for what the job
        needs. When the job settles, escrow repays the pool first, plus a 2% fee, and the operator gets the rest.{" "}
        <InlineLink href="#credit">See how the amount is set</InlineLink>.
      </>
    ),
  },
  {
    q: "Can anyone else put money into the pool?",
    a: (
      <>
        No. The team funds the pool alone. The contract takes deposits only from addresses the team approves, and that allowlist cannot be
        switched off. The 2% fees stay in the pool.
      </>
    ),
  },
  {
    q: "What happens if a customer gets a refund?",
    a: (
      <>
        If the job drew an advance, the advance is written off and the pool takes the loss. Nothing makes the operator pay it back. The
        write-off stays on the operator&apos;s Agent ID for good: its rate drops by up to 15 points and the lost amount comes off what it can
        borrow.
      </>
    ),
  },
  {
    q: "Is an Agent ID collateral?",
    a: (
      <>
        No. It is an identity check. Only an address that holds one can take a job or draw an advance, and credit is kept against the ID rather
        than the wallet, so moving to a new wallet does not clear a write-off. Nothing is seized when an advance fails.
      </>
    ),
  },
  {
    q: "Can this site move funds?",
    a: (
      <>
        No. It is read-only and no wallet connects to it. It shows what the contracts&apos; events say, read through the Floatline API, and never
        asks for keys or codes.
      </>
    ),
  },
  {
    q: "What can the team's Safe change?",
    a: (
      <>
        It can pause new jobs and advances, approve depositors and the customers whose jobs can draw advances, and set the caps within ceilings
        fixed in the bytecode: 100 USDT of lifetime exposure, 10 USDT per advance and 20 USDT per job. Raising the pool&apos;s caps waits 2 days;
        lowering them is immediate. The per-job cap changes at once. It cannot send escrow anywhere except to the job&apos;s customer or
        operator, change how a settlement is split, or edit credit history. In a dispute it chooses which of the two is paid.{" "}
        <InlineLink href="/pool/#powers">See every power the Safe holds</InlineLink>.
      </>
    ),
  },
  {
    q: "Are disputes decided independently?",
    a: (
      <>
        No. The team&apos;s Safe decides them under a written policy and publishes the reason for each decision. During the pilot the team also
        supplies the only customers whose jobs can draw advances. <InlineLink href="/pool/#disputes">Read the dispute policy</InlineLink>.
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
