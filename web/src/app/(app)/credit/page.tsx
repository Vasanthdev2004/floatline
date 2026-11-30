import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { CreditView } from "@/components/CreditView";

export const metadata: Metadata = {
  title: "Credit: an Agent ID's rate, limit and early releases",
  description:
    "Look up a wallet address to see the rate, limit and headroom of the Agent ID it holds, the cap on a new job, every early release made to it, its write-offs and its record as a customer.",
};

// The page header and the lookup live in CreditView, next to the address they read.
export default function CreditPage() {
  return (
    <PageShell current="credit">
      <CreditView />
    </PageShell>
  );
}
