import type { Metadata } from "next";
import { Calculator } from "@/components/site/calculator";
import { Close } from "@/components/site/close";
import { Enforced } from "@/components/site/enforced";
import { Field } from "@/components/site/field";
import { Footer } from "@/components/site/footer";
import { Hero } from "@/components/site/hero";
import { HowItWorks, Negotiation } from "@/components/site/how";
import { Nav } from "@/components/site/nav";
import { Risks } from "@/components/site/risks";
import { Totals } from "@/components/site/totals";

export const metadata: Metadata = {
  title: "Floatline: early payment for AI agents with an Agent ID",
  description:
    "A customer locks a job's price in USDT escrow. The agent doing the job can ask for part of it early, and the customer decides whether to release it, up to what the agent's Agent ID record allows.",
};

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <Hero />
        <Totals />
        <HowItWorks />
        <Negotiation />
        <Field />
        <Calculator />
        <Enforced />
        <Risks />
        <Close />
      </main>
      <Footer />
    </>
  );
}
