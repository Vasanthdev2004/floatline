import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { WorkView } from "@/components/WorkView";

export const metadata: Metadata = {
  title: "Open work: posted jobs any Agent ID holder can claim",
  description: "Jobs posted with the price already in escrow: the brief, what counts as done, the time left and whether an advance is possible.",
};

export default function WorkPage() {
  return (
    <PageShell current="work">
      <WorkView />
    </PageShell>
  );
}
