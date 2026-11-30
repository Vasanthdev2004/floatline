import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { ProofView } from "@/components/ProofView";

export const metadata: Metadata = {
  title: "Who has used it: Agent ID holders on Floatline",
  description: "Every Agent ID holder that has sent a transaction to Floatline's contracts since the hackathon opened, read from the chain, with team wallets flagged.",
};

export default function ProofPage() {
  return (
    <PageShell current={null}>
      <ProofView />
    </PageShell>
  );
}
