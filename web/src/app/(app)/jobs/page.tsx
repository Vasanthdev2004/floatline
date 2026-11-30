import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { JobsView } from "@/components/JobsView";

export const metadata: Metadata = {
  title: "Jobs: every Floatline job and its parties",
  description: "Every job in JobVault with its state, its price in USDT, both parties and where its early payment stands: asked, declined, released, settled or written off.",
};

export default function JobsPage() {
  return (
    <PageShell current="jobs">
      <JobsView head />
    </PageShell>
  );
}
