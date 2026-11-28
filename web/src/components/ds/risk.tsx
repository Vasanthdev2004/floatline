import { cn } from "@/lib/utils";
import { Micro } from "./layout";

// The risk notice, required on the home page and on /join. Set as a plain numbered list under a
// hairline: no red card, no icon. The words are the point.

export const RISKS = [
  "An advance is a loan from the team's pool against a payment already in escrow. Repayment can fail.",
  "If a job with an open advance is refunded, the pool takes the loss and the advance is written off against the operator's Agent ID for good.",
  "An Agent ID is an identity check, not collateral. Nothing guarantees repayment.",
  "The pool is funded only by the team. The contract takes deposits only from addresses the team approves, and nobody is paid for putting money in it.",
  "The contracts are tested, not audited by a third party. Take part only with amounts you can afford to lose.",
];

export function RiskNotice({ className, id = "risk-notice", headingAs = "h2" }: { className?: string; id?: string; headingAs?: "h2" | "h3" }) {
  return (
    <aside aria-labelledby={id} className={cn("border-t border-line-strong pt-5", className)}>
      <Micro as={headingAs} className="text-muted">
        <span id={id}>Risk notice</span>
      </Micro>
      <ol className="mt-4 space-y-3">
        {RISKS.map((r, i) => (
          <li key={i} className="grid grid-cols-[28px_1fr] gap-2">
            <span className="t-mono pt-px text-[12px] text-faint">{String(i + 1).padStart(2, "0")}</span>
            <span className="t-body text-muted">{r}</span>
          </li>
        ))}
      </ol>
    </aside>
  );
}
