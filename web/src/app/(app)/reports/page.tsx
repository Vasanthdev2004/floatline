import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { ReportsView } from "@/components/ReportsView";

export const metadata: Metadata = {
  title: "Field reports: paid answers from Agent ID holders",
  description: "Questions customers paid Agent ID holders to answer, with each delivered report checked against its hash on chain and the settlement behind it.",
};

export default function ReportsPage() {
  return (
    <PageShell current="reports">
      <ReportsView />
    </PageShell>
  );
}
