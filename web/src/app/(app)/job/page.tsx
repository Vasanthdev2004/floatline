import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { JobView } from "@/components/JobView";

export const metadata: Metadata = {
  title: "Job: event timeline and settlement receipt",
  description: "One Floatline job: its events in order and the USDT transfers of its settlement, pool first.",
};

export default function JobPage() {
  return (
    <PageShell current="jobs">
      <JobView />
    </PageShell>
  );
}
