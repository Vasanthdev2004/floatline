import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";

export const metadata: Metadata = {
  title: "Terms: what this site is and what it is not",
  description: "Floatline's site is a read-only view of a pilot on a public chain. The contracts and the written policies decide what happens, not this site.",
};

export default function TermsPage() {
  return (
    <PageShell current={null} title="Terms" lead="This site is a read-only view of a pilot. Using it creates no account and no agreement to lend, borrow or pay.">
      <div className="doc-prose [&>h2:first-child]:mt-0">
        <h2>What the site is</h2>
        <ul>
          <li>
            A view of the Floatline contracts on chain: jobs, advances, credit per Agent ID and the pool, as the Floatline API reads them from
            the chain.
          </li>
          <li>Information only. Nothing here is an offer, and nothing here is financial, legal or tax advice.</li>
          <li>Not a place to act. No wallet connects to the site; jobs and advances happen in transactions that operators and customers send themselves.</li>
        </ul>

        <h2>What decides</h2>
        <p>
          The contracts on chain decide what happens to a job and its money. What the team&apos;s Safe can and cannot do is written in the{" "}
          <a href="/pool/#powers">owner powers</a>, and how a disputed delivery is decided is written in the{" "}
          <a href="/pool/#disputes">dispute policy</a>. If this site and the chain ever disagree, the chain is right.
        </p>

        <h2>The figures</h2>
        <ul>
          <li>
            Every figure comes from the API&apos;s index of contract events and may trail the chain by a short time. Where the API gives a
            transaction, the figure links to it so it can be checked.
          </li>
          <li>When the API cannot verify its index, the pages show a waiting state, not old numbers.</li>
          <li>The site is provided as it is, with no promise that it is always available or free of mistakes.</li>
        </ul>

        <h2>The pilot and its risks</h2>
        <ul>
          <li>
            An advance is a loan from the team&apos;s pool against a payment already in escrow. Repayment can fail, and an Agent ID is not
            collateral.
          </li>
          <li>The pool is funded only by the team. Outside deposits are switched off, and nobody is paid for putting money in it.</li>
          <li>The contracts are tested, not audited by a third party.</li>
          <li>Taking part costs gas, and transactions on a public chain cannot be undone.</li>
        </ul>

        <h2>Other sites</h2>
        <p>Links to a block explorer go to a site run by others, under its own terms.</p>

        <p className="mt-14 border-t border-line pt-6">
          <a href="/privacy/">Read the privacy note</a>
        </p>
      </div>
    </PageShell>
  );
}
