import type { Metadata } from "next";
import { Button } from "@/components/ds";
import { PageShell } from "@/components/PageShell";
import { MovedTo } from "./moved";

// /pool is gone with the pool. Its old links now open /rules: this page sends the visitor there at
// once and shows the link while it does.

export const metadata: Metadata = {
  title: "Moved to Rules",
  description: "The pool page is now the rules page: the caps JobVault enforces and every power of the team's Safe.",
  robots: { index: false },
};

export default function PoolMovedPage() {
  return (
    <PageShell current="rules" title="This page is now Rules" lead="Floatline has no pool any more. The limits, the contract address and the Safe's powers are on the rules page.">
      <MovedTo to="/rules/" />
      <Button href="/rules/" arrow>
        Open the rules
      </Button>
    </PageShell>
  );
}
