import { Calculator } from "@/components/site/calculator";
import { Close } from "@/components/site/close";
import { Enforced } from "@/components/site/enforced";
import { Activity } from "@/components/site/explorer";
import { Footer } from "@/components/site/footer";
import { Hero } from "@/components/site/hero";
import { HowItWorks } from "@/components/site/how";
import { Nav } from "@/components/site/nav";
import { Risks } from "@/components/site/risks";

export default function Page() {
  return (
    <>
      <Nav />
      <main id="top">
        <Hero />
        <HowItWorks />
        <Activity />
        <Calculator />
        <Enforced />
        <Risks />
        <Close />
      </main>
      <Footer />
    </>
  );
}
