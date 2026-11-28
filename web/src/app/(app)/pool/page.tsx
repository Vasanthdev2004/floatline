import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";
import { PolicyNav, PoolHead, PoolView } from "@/components/PoolView";
import { Markdown } from "@/components/Markdown";

export const metadata: Metadata = {
  title: "Pool: caps, losses, the Safe and every owner power",
  description: "FloatPool's caps, what is out on advances, lifetime losses and the reserve, with the written owner powers and dispute policy.",
};

export default function PoolPage() {
  return (
    <PageShell current="pool">
      <PoolHead />
      <PoolView />

      {/* The policies, as written: a hairline where the page turns from numbers to text, a sticky
          table of contents on the left and the 760px text column on the right. */}
      <div className="mt-20 border-t border-line pt-20 md:mt-32 md:pt-32 lg:grid lg:grid-cols-12 lg:gap-6">
        <PolicyNav className="lg:col-span-3" />
        <div className="mt-12 lg:col-span-9 lg:mt-0">
          <section id="powers" aria-labelledby="powers-h">
            <h3 id="powers-h" className="text-[28px] font-medium leading-[1.2] tracking-[-0.015em] text-ink">
              Owner powers
            </h3>
            <Markdown file="PERMISSIONS.md" box={["Risk notice"]} className="mt-8" />
          </section>
          <section id="disputes" aria-labelledby="disputes-h" className="mt-20 md:mt-32">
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
