import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { VerifyView } from "@/components/VerifyView";

export const metadata: Metadata = {
  title: "Check it yourself: how to verify Floatline",
  description: "Each claim Floatline makes and where to check it: the one JobVault contract, the Agent ID holders it checked, delivered reports against their hashes, early payments against the price, the live rules, and the test record.",
};

export default function VerifyPage() {
  return (
    <PageShell current={null}>
      <VerifyView />
    </PageShell>
  );
}
