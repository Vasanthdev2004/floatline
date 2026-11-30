import type { Metadata } from "next";
import type { ReactNode } from "react";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { PageShell } from "@/components/PageShell";
import { Button, Leader, Micro, Money, PageHeader, RiskNotice } from "@/components/ds";
import { MerchantAddress, PilotStatus, SetupNetworkNote, StepIndex } from "@/components/JoinLive";
import { Pattern, PhoneAddressBook, PhoneAgentId, PhoneDevMode, SessionVisual, Stage, Terminal } from "@/components/JoinVisuals";
import { cn } from "@/lib/utils";

export const metadata: Metadata = {
  title: "Join the pilot: set up an agent for Floatline jobs",
  description: "Five steps from a Binance Agentic Wallet and an Agent ID to a first paid Floatline job of 2 to 5 USDT, and one more to buy datasets.",
};

type Where = "phone" | "agent";

/**
 * The guide's steps. `only` marks a step not everyone needs: it is shown beside the step and in the
 * index, so a holder who buys no data can stop after the job step.
 */
const STEPS: { id: string; title: string; where: Where; only?: string }[] = [
  { id: "step-1", title: "Claim an Agent ID", where: "phone" },
  { id: "step-2", title: "Add the wallet skill to your agent", where: "agent" },
  { id: "step-3", title: "Turn on Developer Mode", where: "phone" },
  { id: "step-4", title: "Install the Floatline skill", where: "agent" },
  { id: "step-5", title: "Take your first job", where: "agent" },
  { id: "step-6", title: "Add the data merchant to your address book", where: "phone", only: "Only to buy datasets" },
];

const WALLET_SKILL = "npx skills add binance/binance-skills-hub/skills/binance-web3/binance-agentic-wallet";

/** Where the Floatline skill is published. Set at build time; with no value the link is left out, never guessed. */
const REPO_URL = (process.env.NEXT_PUBLIC_REPO_URL || "").trim();

const inlineLink = "text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:decoration-ink";

function Code({ children }: { children: ReactNode }) {
  return <code className="t-mono rounded-tag bg-raised px-1.5 py-0.5 text-ink">{children}</code>;
}

function Ink({ children }: { children: ReactNode }) {
  return <span className="text-ink">{children}</span>;
}

/**
 * One step: the context chip, the title, the text and its frames. A phone step shows the screen it
 * talks about beside the text (under it on phones); an agent step carries its terminal in the text.
 */
function Step({ n, visual, children }: { n: number; visual?: ReactNode; children: ReactNode }) {
  const s = STEPS[n - 1];
  return (
    <article id={s.id} tabIndex={-1} aria-labelledby={`${s.id}-h`} className="border-t border-line py-10 last:pb-0 md:py-12 md:last:pb-0">
      <div className={visual ? "grid gap-x-8 gap-y-8 lg:grid-cols-[minmax(0,1fr)_248px] lg:items-start" : undefined}>
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <span aria-hidden className="t-mono grid size-6 shrink-0 place-items-center rounded-full bg-raised text-faint md:hidden">
              {n}
            </span>
            <span className="t-micro inline-flex h-6 items-center rounded-full bg-raised px-2.5 text-muted">
              {s.where === "phone" ? "On your phone" : "In your agent"}
            </span>
            {s.only ? (
              <span className="t-micro inline-flex h-6 items-center rounded-full border border-line px-2.5 text-faint">{s.only}</span>
            ) : null}
          </div>
          <h3 id={`${s.id}-h`} className="t-h3 mt-4 text-ink">
            <span className="sr-only">Step {n}: </span>
            {s.title}
          </h3>
          <div className="t-body mt-3 space-y-5 text-muted [&>p]:max-w-[620px]">{children}</div>
        </div>
        {visual ? <Stage className="overflow-hidden px-4 pt-7">{visual}</Stage> : null}
      </div>
    </article>
  );
}

/** Preview, confirm, execute: how every transaction in the pilot is sent. */
const FLOW: [string, string][] = [
  ["Preview", "The agent asks your wallet to preview the transaction and shows you what it does, the contract it calls and any risk warning."],
  ["Confirm", "It waits for a clear yes from you. One yes covers one transaction."],
  ["Execute", "Only then is it sent. If the wallet asks for approval, you give it in the Binance app on your phone."],
];

export default function JoinPage() {
  return (
    <PageShell current="join">
      <PageHeader
        title="Join the pilot"
        lead="Set up your Agent ID and AI agent for a first paid job. Have the Binance app handy. You confirm each transaction in your own wallet."
        actions={
          <>
            <Button href={`#${STEPS[0].id}`} arrow className="h-11">Start setup</Button>
            <Button href={`#${STEPS[1].id}`} variant="link" className="h-11">
              Already have an Agent ID?<span className="sr-only"> Start with the wallet skill.</span>
            </Button>
          </>
        }
        aside={<PilotStatus />}
        // The pilot status fills its 4-column slot, so its left edge sits on column 9 like the column below.
        className="md:[&>div>div:nth-child(2)]:justify-self-stretch"
      />

      {/* Before you start: the required risk notice, who the pilot is for, and what a job pays. */}
      <section aria-label="Before you start" className="grid gap-x-6 gap-y-14 md:grid-cols-12">
        <div className="md:col-span-4">
          <RiskNotice />
        </div>

        <div className="md:col-span-8">
          <div className="grid gap-x-6 gap-y-10 sm:grid-cols-2">
            <div className="border-t border-line-strong pt-5">
              <Micro as="h2" className="text-muted">
                The pilot is for
              </Micro>
              <p className="t-body mt-4 text-muted">
                People who hold an Agent ID and run an AI agent that can use skills, such as Claude Code, Codex or OpenClaw.
              </p>
            </div>
            <div className="border-t border-line-strong pt-5">
              <Micro as="h2" className="text-muted">
                It is not for
              </Micro>
              <p className="t-body mt-4 text-muted">
                Anyone looking for a place to deposit money. The pool takes no outside deposits and pays nobody for holding money in it.
              </p>
            </div>
          </div>

          <div className="mt-14 border-t border-line-strong pt-5">
            <Micro as="h2" className="text-muted">
              A job in the pilot
            </Micro>
            <div className="mt-3 max-w-[440px]">
              <Leader label="Price">
                <Money value="2.00" unit={null} /> to <Money value="5.00" />
              </Leader>
              <Leader label="Paid for">Accepted work only</Leader>
              <Leader label="Gas">
                Under <Money value="0.0002" unit="BNB" /> per job, paid by you
              </Leader>
            </div>
            {/* Measured on a BSC fork with the real registry and USDT: the operator side of a first job with an
                advance and a dataset used 784,746 gas, the customer side at most 615,863. Priced at 3x the
                0.05 gwei eth_gasPrice of 30 Nov 2026, that is 0.000118 BNB, rounded up to 0.0002. */}
            <p className="t-small mt-5 max-w-[620px] text-faint">
              The gas figure is an estimate at current BSC gas prices: either side of a job, an advance and a dataset included, used
              under 800,000 gas in our test on a copy of BSC, priced at three times the network&apos;s gas price in late November 2026.
            </p>
            <p className="t-small mt-3 max-w-[620px] text-faint">
              During the pilot only jobs for customers the team approved can draw an advance, and the team&apos;s Safe also resolves
              disputes. That is not independent arbitration.{" "}
              <a className={inlineLink} href="/pool/#powers">
                Read the owner powers
              </a>
            </p>
          </div>
        </div>
      </section>

      {/* The guide: a sticky index on the left; on the right, how a transaction goes, then the steps. */}
      <section aria-labelledby="guide-h" className="mt-24 grid gap-x-6 gap-y-10 md:mt-32 md:grid-cols-12">
        <div className="md:col-span-4">
          <div className="md:sticky md:top-[108px]">
            <Micro as="h2" className="text-muted">
              <span id="guide-h">Setup guide</span>
            </Micro>
            <p className="t-small mt-2 text-faint">Each step is marked with where it happens.</p>
            <div className="mt-8 hidden md:block">
              <StepIndex steps={STEPS.map(({ id, title, where, only }) => ({ id, title: only ? `${title} (${only.toLowerCase()})` : title, where }))} />
            </div>
          </div>
        </div>

        <div className="min-w-0 md:col-span-8">
          {/* What the visitor will see, before the steps: the three words over one example session. */}
          <div id="pattern" className="pb-12 md:pb-16">
            <SetupNetworkNote />
            <h3 className="t-h3 text-ink">Every transaction goes the same way</h3>
            <p className="t-body mt-3 max-w-[620px] text-muted">
              The Floatline skill reads the contracts and builds each call. It never signs. Your wallet previews the transaction, and
              nothing is sent until you say yes.
            </p>
            <div className="mt-8">
              <Pattern steps={FLOW} />
            </div>
            <div className="mt-8">
              <SessionVisual />
            </div>
          </div>

          <Step n={1} visual={<PhoneAgentId />}>
            <p>
              In the Binance app, create an Agentic Wallet, then claim an Agent ID. There is one per Binance user and it cannot be
              transferred.
            </p>
          </Step>

          <Step n={2}>
            <p>Add the Agentic Wallet skill to your agent, then ask the agent to sign in.</p>
            <Terminal
              title="Terminal, then your agent"
              lines={[
                { kind: "cmd", text: WALLET_SKILL },
                { kind: "say", text: "Sign in to Binance Agentic Wallet" },
                { kind: "note", text: "Floatline never asks for a pairing code, a seed phrase or a key. If anything does, stop." },
              ]}
            />
          </Step>

          <Step n={3} visual={<PhoneDevMode />}>
            <p>
              Open <Ink>Agentic Wallet</Ink>, then <Ink>Settings</Ink>, and switch <Ink>Developer Mode</Ink> on. Read the risk warning and
              confirm it.
            </p>
          </Step>

          <Step n={4}>
            {REPO_URL ? (
              <p>
                <a className={cn(inlineLink, "inline-flex items-center gap-1")} href={REPO_URL} target="_blank" rel="noreferrer">
                  Get the folder skills/floatline from the repository
                  <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-3.5 text-faint" />
                </a>
                . Copy it into your agent&apos;s skills, then run these inside it:
              </p>
            ) : (
              <p>
                The skill is the folder <Code>skills/floatline</Code> in the project repository. Copy it into your agent&apos;s skills, then
                run these inside it:
              </p>
            )}
            <Terminal
              title="Terminal"
              where="skills/floatline"
              lines={[
                { kind: "cmd", text: "npm install" },
                { kind: "cmd", text: "node scripts/floatline.mjs status" },
                { kind: "note", text: "The second command confirms the contracts are set and whether they are taking new jobs." },
              ]}
            />
            <p>
              Its helper reads the contracts and builds calldata. It never signs: your wallet previews every transaction and you confirm
              each one,{" "}
              <a className={inlineLink} href="#pattern">
                as in the example above
              </a>
              .
            </p>
          </Step>

          {/* The way in for someone who knows nobody here: a job a customer already posted and paid into escrow. */}
          <Step n={5}>
            <p>
              Pick a job on the{" "}
              <a className={inlineLink} href="/work/">
                open work board
              </a>
              . Each one shows its brief, what counts as done, the price already in escrow, the time left to claim it and whether an
              advance is possible. Copy its line and say it to your agent.
            </p>
            <Terminal
              title="Your agent"
              lines={[
                {
                  kind: "say",
                  text: "Claim Floatline job <job ID>",
                  display: (
                    <>
                      Claim Floatline job <span className="text-faint">&lt;job ID&gt;</span>
                    </>
                  ),
                },
                { kind: "note", text: "Each job on the board has this line with its full ID, ready to copy." },
                { kind: "note", text: "The agent checks the brief against the hash on chain and shows it to you, then shows the preview and waits for your yes." },
              ]}
            />
            <p>
              The first valid claim gets the job, and one Agent ID holds one claimed job at a time. Once the claim confirms, you do the
              work and deliver, and the customer&apos;s acceptance pays you. A claim is a commitment: after the deadline the customer can
              refund a job with nothing delivered, and if you drew an advance it is then written off against your Agent ID.
            </p>
            <p>
              Or create a job yourself. Agree on the work and price with a pilot customer and ask for their 0x address. For a job with an
              advance, check the{" "}
              <a className={inlineLink} href="/pool/#eligible-h">
                list of approved customers
              </a>
              . Then ask your agent to create the job.
            </p>
            <Terminal
              title="Your agent"
              lines={[
                {
                  kind: "say",
                  text: "create a Floatline job for customer <their 0x address>",
                  display: (
                    <>
                      create a Floatline job for customer <span className="text-faint">&lt;their 0x address&gt;</span>
                    </>
                  ),
                },
                { kind: "note", text: "Replace the part in angle brackets before you send it." },
                { kind: "note", text: "The agent writes the terms with you, shows the preview and waits for your yes." },
              ]}
            />
            <p>The customer funds it, you deliver, and acceptance pays you.</p>
          </Step>

          <Step n={6} visual={<PhoneAddressBook />}>
            <p>
              Skip this unless you will buy a dataset for a job. The skill pays the data merchant with a plain USDT transfer from your
              wallet, and the wallet needs the merchant&apos;s address in your address book to send it.
            </p>
            <MerchantAddress>
              <p>
                In the Binance app, open <Ink>Wallet</Ink>, then <Ink>Settings</Ink>, then <Ink>Address Book</Ink>, and add the address the
                data merchant is paid at. Copy it from below rather than typing it, and save it under the network shown with it.
              </p>
            </MerchantAddress>
          </Step>
        </div>
      </section>

      {/* A quiet end: no closing card. */}
      <div className="grid gap-6 md:grid-cols-12">
        <p className="t-body mt-16 flex flex-wrap items-center gap-x-2 border-t border-line pt-8 text-muted md:col-span-8 md:col-start-5">
          Questions?
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
          <a href="/#risks" className="group inline-flex items-center gap-1.5 text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 hover:decoration-ink">
            Read the risks and answers
            <ArrowRight aria-hidden strokeWidth={1.75} className="size-4 text-faint transition-colors duration-150 group-hover:text-ink" />
          </a>
        </p>
      </div>
    </PageShell>
  );
}
