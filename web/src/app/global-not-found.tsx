import { THEME_SCRIPT } from "@/lib/theme-script";
import { PointerLight } from "@/components/ds/pointer-light";
import type { Metadata, Viewport } from "next";
import "@/styles/globals.css";
import { ArrowRight } from "lucide-react";
import { fontVars } from "@/lib/fonts";
import { Micro, PageHeader } from "@/components/ds";
import { Footer } from "@/components/site/footer";
import { Lost } from "@/components/site/lost";
import { Nav } from "@/components/site/nav";

// The 404 page for every address the site does not have. The app has two root layouts (the home page
// and the data pages), so there is no single layout to build it from: this file is a whole document,
// built like the layouts. It is exported as out/404.html.

export const metadata: Metadata = {
  title: "Page not found: Floatline",
  description: "This address is not a page of the Floatline site.",
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#0b0e11" };

const PLACES: { href: string; name: string; what: string }[] = [
  { href: "/", name: "Home", what: "What Floatline is and how a job runs" },
  { href: "/jobs/", name: "Jobs", what: "Every job, one row each, with its status and both parties" },
  { href: "/credit/", name: "Credit", what: "Look up a wallet address: rate, limit and history of its Agent ID" },
  { href: "/rules/", name: "Rules", what: "The caps JobVault enforces, who signs each move, the Safe's powers and the written policies" },
  { href: "/join/", name: "Join the pilot", what: "The setup guide for an operator" },
];

export default function GlobalNotFound() {
  return (
    <html lang="en" className={fontVars} data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <Nav current={null} />
        <main id="top" className="wrap min-h-[70vh] pb-24 md:pb-32">
          <PageHeader
            kicker={<Micro>404 · Nothing is published at this address</Micro>}
            title="This page does not exist"
            lead="A job page needs a job ID and a credit page needs a wallet address, both starting with 0x. Names are not looked up. These pages do exist:"
            aside={<Lost />}
          />
          <nav aria-label="Pages of the site">
            <ul className="border-t border-line">
              {PLACES.map((p) => (
                <li key={p.href}>
                  <a href={p.href} className="group grid grid-cols-[1fr_auto] items-center gap-x-6 gap-y-1 border-b border-line py-5 md:grid-cols-12 md:py-6">
                    <span className="t-h3 text-ink md:col-span-4">{p.name}</span>
                    <span className="t-body col-start-1 row-start-2 text-muted transition-colors duration-150 group-hover:text-ink md:col-span-7 md:col-start-5 md:row-start-1">
                      {p.what}
                    </span>
                    <ArrowRight
                      aria-hidden
                      strokeWidth={1.75}
                      className="col-start-2 row-span-2 row-start-1 size-4 text-faint transition-colors duration-150 group-hover:text-ink md:col-span-1 md:col-start-12 md:row-span-1 md:justify-self-end"
                    />
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        </main>
        <Footer />
        <PointerLight />
      </body>
    </html>
  );
}
