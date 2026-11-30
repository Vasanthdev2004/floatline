import { cn } from "@/lib/utils";
import { Micro } from "./layout";

// The risk notice, required on the home page and on /join. Set as a plain numbered list under a
// hairline: no red card, no icon. The words are the point. They carry the honesty text the spec
// requires wherever early payments are described (section 14, with A11 and A14).

export const RISKS = [
  "An early payment is part of the customer's own escrowed price, paid to the operator before delivery. The customer decides whether to release it, and JobVault caps it by the operator's Agent ID record.",
  "If the operator does not deliver, the customer can get back only what is still in escrow. The released amount is written off against the operator's Agent ID, and nobody reimburses the customer. The contract cannot take money back from a wallet.",
  "An Agent ID is an identity check, not collateral. Nothing guarantees the work or any repayment.",
  "A credited job is evidence of an on-chain action between two Agent IDs, not proof of independent work.",
  "Floatline charges no protocol fee; each user pays BSC network gas. There are no returns for anyone.",
  "The contract is tested, not audited by a third party. Take part only with amounts you can afford to lose.",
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
