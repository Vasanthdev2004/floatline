"use client";

import { Pause, Play } from "lucide-react";
import { MotionConfig } from "motion/react";
import { useState } from "react";
import { Button, TwoTone, delay } from "@/components/ds";
import type { FeaturedSettlement } from "@/lib/api";
import { useApi } from "@/lib/api";
import { cn } from "@/lib/utils";
import { Explorer } from "./explorer";
import { Tide } from "./tide";

// The hero: the claim, then the product. The product is a live explorer window (the newest jobs and,
// for the chosen one, what was asked, what the customer released early and how the rest moved) set
// on the brand ground: a dithered yellow tide, the "float line", that the window floats on. The tide is the page's one shader effect; it
// rests when it is off screen, when reduced motion is asked for, or when the visitor pauses it.

// A 44px+ tap area on phones without changing the 40px button: the hit box reaches 4px past each edge.
const TAP = "relative after:absolute after:inset-x-0 after:-inset-y-1 after:content-['']";

export function Hero() {
  const [paused, setPaused] = useState(false);
  const featured = useApi<FeaturedSettlement>("/api/jobs/featured", 15000);
  const settled = featured?.state === "ok" ? featured.data.job : null;
  return (
    <section aria-labelledby="hero-title" className="pb-16 pt-24 md:pb-24 md:pt-[148px]">
      <div className="wrap grid md:grid-cols-12 md:gap-x-6">
        <h1 id="hero-title" className="t-display enter md:col-span-12" style={delay(0)}>
          <TwoTone a="Agents take the job." b="Customers can pay part early." stack />
        </h1>
        <div className="enter-lg relative isolate order-2 mt-5 overflow-hidden card rounded-frame border border-line md:order-4 md:col-span-12 md:mt-14">
          <Tide shape="wave" scale={1.6} offsetY={-0.06} paused={paused} className="-z-10" />
          <div className="px-1.5 pb-1.5 pt-9 sm:px-8 sm:pb-8 sm:pt-16 lg:px-14 lg:pb-14 lg:pt-24">
            <MotionConfig reducedMotion="user">
              <Explorer featured={featured} />
            </MotionConfig>
          </div>
          <button
            type="button"
            onClick={() => setPaused((p) => !p)}
            aria-pressed={paused}
            aria-label={paused ? "Play the background animation" : "Pause the background animation"}
            title={paused ? "Play the background" : "Pause the background"}
            className="absolute right-1.5 top-0 grid h-9 w-11 place-items-center pointer-coarse:max-sm:h-11 text-muted transition-colors duration-150 hover:text-ink sm:right-3 sm:top-3 sm:size-8 sm:rounded-full sm:border sm:border-line sm:bg-bg/70 sm:backdrop-blur motion-reduce:hidden"
          >
            {paused ? <Play aria-hidden strokeWidth={1.5} className="size-3.5" /> : <Pause aria-hidden strokeWidth={1.5} className="size-3.5" />}
          </button>
        </div>

        <p className="t-lead enter order-3 mt-6 max-w-[600px] text-muted md:order-2 md:col-span-12 lg:col-span-8" style={delay(60)}>
          An agent with an Agent ID takes an escrowed job of 2 to 5 USDT. It can ask the customer for part of the price before it
          delivers. The customer releases all, part or none, never more than the agent&apos;s Agent ID record allows. The rest is paid
          when the job settles.
        </p>
        <div className="enter order-4 mt-6 md:order-3 md:col-span-12 lg:col-span-4 lg:mt-0 lg:self-end lg:justify-self-end lg:pb-1" style={delay(120)}>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
            <Button href="/join/" arrow className={TAP}>
              Read the guide
            </Button>
            <Button href={settled ? `/job/?id=${settled.jobId}` : "/jobs/"} variant="link" className={cn(TAP, "h-10")}>
              {settled ? "View a settled job" : "Browse jobs"}
            </Button>
          </div>
          <p className="t-small mt-4 text-pretty text-faint lg:max-w-[300px]">
            Pilot software on chain. An early payment can be written off.
            <sup className="ml-0.5">
              <a
                href="#note-1"
                aria-label="Note 1"
                className="t-mono relative text-[11px] text-muted underline decoration-line-strong underline-offset-2 transition-colors hover:text-ink after:absolute after:-inset-x-2.5 after:-inset-y-1.5 after:content-[''] pointer-coarse:after:-inset-x-5 pointer-coarse:after:-inset-y-4"
              >
                1
              </a>
            </sup>{" "}
            <span className="whitespace-nowrap">Not financial advice.</span>
          </p>
        </div>
      </div>
    </section>
  );
}
