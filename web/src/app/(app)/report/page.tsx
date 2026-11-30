import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { ReportView } from "@/components/ReportView";

export const metadata: Metadata = {
  title: "Field report: the question, the answer and the money behind it",
  description: "One delivered report, hashed in your browser against the job's delivery hash, next to its brief, its settlement and the analyst's credit change.",
};

export default function ReportPage() {
  return (
    <PageShell current="reports">
      <ReportView />
    </PageShell>
  );
}
