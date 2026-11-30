import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { VerifyView } from "@/components/VerifyView";

export const metadata: Metadata = {
  title: "Check it yourself: how to verify Floatline",
  description: "Each claim Floatline makes and where to check it: the contracts, the Agent ID holders who used them, delivered reports against their hashes, the pool's repayment, and the test record.",
};

export default function VerifyPage() {
  return (
    <PageShell current={null}>
      <VerifyView />
    </PageShell>
  );
}
