import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { PolicyNav, RulesHead, RulesView } from "@/components/RulesView";
import { Markdown } from "@/components/Markdown";

export const metadata: Metadata = {
  title: "Rules: the caps JobVault enforces and every Safe power",
  description:
    "The cap on one job, how an Agent ID's rate and limit move, when a settlement is credited, who signs each exit, and what the team's Safe can and cannot do, read from JobVault.",
};

export default function RulesPage() {
  return (
    <PageShell current="rules">
      <RulesHead />
      <RulesView />

      {/* The policies, as written: a hairline where the page turns from rules to text, a sticky
          table of contents on the left and the 760px text column on the right. */}
      <div className="mt-20 border-t border-line pt-20 md:mt-32 md:pt-32 lg:grid lg:grid-cols-12 lg:gap-6">
        <PolicyNav className="lg:col-span-3" />
        <div className="mt-12 lg:col-span-9 lg:mt-0">
          <section id="powers" aria-labelledby="powers-h" className="scroll-mt-24">
            <h3 id="powers-h" className="text-[28px] font-medium leading-[1.2] tracking-[-0.015em] text-ink">
              Owner powers
            </h3>
            <Markdown file="PERMISSIONS.md" box={["Risk notice"]} className="mt-8" />
          </section>
          <section id="disputes" aria-labelledby="disputes-h" className="mt-20 scroll-mt-24 md:mt-32">
            <h3 id="disputes-h" className="text-[28px] font-medium leading-[1.2] tracking-[-0.015em] text-ink">
              Dispute policy
            </h3>
            <Markdown file="DISPUTE-POLICY.md" className="mt-8" />
          </section>
        </div>
      </div>
    </PageShell>
  );
}
