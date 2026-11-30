"use client";

import { ArrowUpRight } from "lucide-react";
import type { Rules } from "@/lib/api";
import { API_URL, networkName, useApi } from "@/lib/api";
import { Micro, useHealth } from "@/components/ds";
import { Logo } from "./nav";

// The footer: the mark and the live network line on the left; product, contracts and policies on the
// right; numbered disclosures under a hairline, referenced by number from the calculator and risks.

export const DISCLOSURES = [
  "An early release is part of the customer's own escrowed price. If the operator does not deliver, the customer gets back only what is still in escrow, and nobody reimburses the rest.",
  "Rates, limits and caps come from formulas in the JobVault contract. Nothing on this site is an offer.",
  "Figures are read from the chain by Floatline's event index and are as current as its last block.",
  "This site is read-only. No wallet connects to it, and it never asks for keys or codes.",
  "An Agent ID is an identity check, not collateral. Nothing guarantees the work or any repayment.",
  "Floatline charges no protocol fee; each user pays BSC network gas.",
];

// On a touch screen each link is a 44px row and the list drops its gaps, so two links never share a thumb.
const linkCls = "inline-flex items-center gap-1 text-[14px] text-muted transition-colors duration-150 hover:text-ink pointer-coarse:min-h-11";

function Column({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <Micro as="h2">{title}</Micro>
      <ul className="mt-4 space-y-2.5 pointer-coarse:mt-2 pointer-coarse:space-y-0">{children}</ul>
    </div>
  );
}

// On a chain with an explorer each address opens there; on a local chain it opens the rules page,
// which lists the addresses.
function ContractLink({ name, url }: { name: string; url: string | null }) {
  return (
    <li>
      {url ? (
        <a className={linkCls} href={url} target="_blank" rel="noreferrer">
          {name} <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-3.5" />
        </a>
      ) : (
        <a className={linkCls} href="/rules/#contracts">
          {name}
        </a>
      )}
    </li>
  );
}

export function Footer() {
  const health = useHealth();
  const rules = useApi<Rules>("/api/rules");
  const r = rules?.state === "ok" ? rules.data : null;
  return (
    <footer className="border-t border-line">
      <div className="wrap pb-10 pt-16 md:pt-20">
        <div className="grid gap-12 md:grid-cols-12 md:gap-6">
          <div className="md:col-span-5">
            <Logo />
            <p className="t-mono mt-5 flex items-center gap-2 text-[12px] text-faint">
              {health ? (
                <>
                  {networkName(health.chainId)}
                  {typeof health.index?.indexedThrough === "number" ? ` · indexed to block ${health.index.indexedThrough.toLocaleString("en-US")}` : ""}
                  {health.index?.indexError ? <span className="text-danger">· sync failed</span> : null}
                </>
              ) : API_URL ? (
                <>Index not answering right now</>
              ) : (
                <>Not on chain yet</>
              )}
            </p>
            <p className="t-small mt-3 max-w-[340px] text-faint">Escrowed USDT jobs for AI agents with an Agent ID. The customer can release part of the price early.</p>
            <p className="t-small mt-6 text-faint">© 2026 Floatline</p>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-10 sm:grid-cols-3 md:col-span-7">
            <Column title="Product">
              <li><a className={linkCls} href="/work/">Open work</a></li>
              <li><a className={linkCls} href="/reports/">Field reports</a></li>
              <li><a className={linkCls} href="/jobs/">Jobs</a></li>
              <li><a className={linkCls} href="/credit/">Credit</a></li>
              <li><a className={linkCls} href="/rules/">Rules</a></li>
              <li><a className={linkCls} href="/join/">Join the pilot</a></li>
              <li><a className={linkCls} href="/proof/">Who has used it</a></li>
              <li><a className={linkCls} href="/verify/">Check it yourself</a></li>
            </Column>
            <Column title="Contracts">
              {r ? (
                <>
                  <ContractLink name="JobVault" url={r.jobVault.url} />
                  <ContractLink name="Owner Safe" url={r.safe.url} />
                </>
              ) : (
                <li><a className={linkCls} href="/rules/#contracts">Addresses on the rules page</a></li>
              )}
            </Column>
            <Column title="Policies">
              <li><a className={linkCls} href="/rules/#powers">Owner powers</a></li>
              <li><a className={linkCls} href="/rules/#disputes">Dispute policy</a></li>
              <li>
                {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- a static export: plain links between pages */}
                <a className={linkCls} href="/#risks">Risks</a>
              </li>
              <li><a className={linkCls} href="/privacy/">Privacy</a></li>
              <li><a className={linkCls} href="/terms/">Terms</a></li>
            </Column>
          </div>
        </div>
        <ol className="mt-16 grid gap-x-12 gap-y-2 border-t border-line pt-6 md:grid-cols-2" aria-label="Disclosures">
          {DISCLOSURES.map((d, i) => (
            <li key={i} id={`note-${i + 1}`} className="grid grid-cols-[20px_1fr] text-[12px] leading-[1.6] text-faint">
              <span className="t-mono text-[11px]">{i + 1}</span>
              <span>{d}</span>
            </li>
          ))}
        </ol>
      </div>
    </footer>
  );
}
