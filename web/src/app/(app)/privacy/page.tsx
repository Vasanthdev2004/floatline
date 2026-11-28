import type { Metadata } from "next";
import { PageShell } from "@/components/PageShell";

export const metadata: Metadata = {
  title: "Privacy: what this site reads and what it does not keep",
  description: "Floatline's site is read-only: no accounts, no wallet connection, no cookies or analytics of its own.",
};

export default function PrivacyPage() {
  return (
    <PageShell current={null} title="Privacy" lead="This site shows what is already public on chain. It has no accounts and asks for nothing about you.">
      <div className="doc-prose [&>h2:first-child]:mt-0">
        <h2>What the site does</h2>
        <ul>
          <li>It is read-only. No wallet connects to it and it cannot sign or send a transaction.</li>
          <li>It has no accounts, no sign-in and no contact form.</li>
          <li>The site itself sets no cookies and runs no analytics or tracking scripts.</li>
        </ul>

        <h2>What leaves your browser</h2>
        <ul>
          <li>
            <strong>Lookups.</strong> The pages fetch their data from the Floatline API. When you paste a wallet address or open a job, that
            address or job ID is sent to the API as part of the request, and to no other service. It is also written into the page&apos;s
            own address bar, so a lookup can be linked; opening such a link shows it to the site&apos;s host as part of the page address.
          </li>
          <li>
            <strong>Fonts.</strong> The typefaces are served from this site&apos;s own host. No request goes to a font service.
          </li>
          <li>
            <strong>Server logs.</strong> Whoever hosts the site and the API may log requests, such as the IP address, the time and the page
            asked for, as web hosts usually do.
          </li>
          <li>
            <strong>Explorer links.</strong> Amounts, addresses and transactions link to a block explorer. Following one takes you to that
            site, under its own terms.
          </li>
        </ul>

        <h2>What is public anyway</h2>
        <p>
          Wallet addresses, .ai names, jobs, advances and transfers shown here are read from the public chain the contracts run on, where
          anyone can read them. This site cannot change or remove them.
        </p>

        <h2>In your browser</h2>
        <p>
          The site stores one thing in your browser: whether you chose the light or the dark theme. It stays in this browser and is
          sent nowhere. A copy button writes to your clipboard only when you press it.
        </p>

        <p className="mt-14 border-t border-line pt-6">
          <a href="/terms/">Read the terms</a>
        </p>
      </div>
    </PageShell>
  );
}
