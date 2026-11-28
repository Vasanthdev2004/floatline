import type { ReactNode } from "react";
import { PageHeader } from "@/components/ds";
import { Footer } from "@/components/site/footer";
import { Nav, type NavKey } from "@/components/site/nav";

export type NavWord = NavKey | null;

// A data or document page: the header, a main in normal flow on the 1192px grid, and the footer.
// Data pages end in the footer; there is no sales banner after a table.
export function PageShell({ current, title, lead, children }: { current: NavWord; title?: ReactNode; lead?: ReactNode; children: ReactNode }) {
  return (
    <>
      <Nav current={current} />
      <main id="top" className="wrap min-h-[70vh] pb-24 md:pb-32">
        {title ? <PageHeader title={title} lead={lead} /> : null}
        {children}
      </main>
      <Footer />
    </>
  );
}
