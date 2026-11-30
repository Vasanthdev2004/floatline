import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { JobView } from "@/components/JobView";

export const metadata: Metadata = {
  title: "Job: early payment, receipt and timeline",
  description:
    "One Floatline job: the asks and answers on an early payment, both Agent ID records and the cap they allow, where the price went in at most two transactions, and every event behind it.",
};

export default function JobPage() {
  return (
    <PageShell current="jobs">
      <JobView />
    </PageShell>
  );
}
