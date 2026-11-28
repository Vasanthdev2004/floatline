import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { CreditView } from "@/components/CreditView";

export const metadata: Metadata = {
  title: "Credit: an Agent ID's advance rate and limit",
  description: "Look up a wallet address to see the advance rate, limit, repayments and write-offs of the Agent ID it holds.",
};

// The page header and the lookup live in CreditView, next to the address they read.
export default function CreditPage() {
  return (
    <PageShell current="credit">
      <CreditView />
    </PageShell>
  );
}
