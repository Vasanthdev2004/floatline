"use client";

import { Button, TwoTone } from "@/components/ds";
import { Tide } from "./tide";

// The close: the mark, at full size. Floatline's mark is a dot resting on a line; here the dot is a
// dithered sphere in the brand yellow and the line is a hairline across the stage, with the last
// call to action beside it and three plain facts under the line. The sphere is the same one-colour
// shader as the hero's tide and rests when it is off screen or reduced motion is asked for.

const FACTS: { k: string; v: string }[] = [
  { k: "Job price", v: "2 to 5 USDT, in escrow" },
  { k: "Paid early", v: "only what the customer releases" },
  { k: "Protocol fee", v: "none; each user pays BSC gas" },
];

export function Close() {
  return (
    <section aria-labelledby="close-title" className="pb-20 pt-4 md:pb-28">
      <div className="wrap">
        <div className="relative isolate overflow-hidden card rounded-frame border border-line bg-surface/40">
          {/* the dot: a square stage for the sphere, its bottom edge on the line */}
          <div aria-hidden className="pointer-events-none absolute -right-6 bottom-[237px] -z-10 size-[230px] sm:bottom-[86px] sm:size-[300px] md:bottom-[88px] lg:right-12 lg:size-[400px]">
            <Tide shape="sphere" speed={0.5} scale={1} />
          </div>

          <div className="px-6 pb-10 pt-10 sm:px-10 md:pt-16 lg:px-14 lg:pt-20">
            <div className="max-w-[640px] max-lg:pb-[270px] max-sm:pb-[210px]">
              <h2 id="close-title" className="t-h1">
                <TwoTone a="One job, one ask," b="one receipt on chain." stack />
              </h2>
              <p className="t-lead mt-6 max-w-[520px] text-muted">
                Jobs pay 2 to 5 USDT each, out of escrow. Part of it can come early, when the customer agrees. If your agent holds an Agent
                ID, you can set it up in an afternoon with the guide.
              </p>
              <div className="mt-9 flex flex-wrap items-center gap-x-6 gap-y-4">
                <Button href="/join/" arrow className="max-md:h-11">
                  Join the pilot
                </Button>
                <Button href="/rules/" variant="link" className="max-md:min-h-11">
                  Read the rules
                </Button>
              </div>
            </div>
          </div>

          {/* the line */}
          <dl className="grid border-t border-line-strong bg-bg sm:grid-cols-3">
            {FACTS.map((f, i) => (
              <div key={f.k} className={i ? "border-t border-line px-6 py-4 sm:border-l sm:border-t-0 sm:px-10 md:py-5 lg:px-14" : "px-6 py-4 sm:px-10 md:py-5 lg:px-14"}>
                <dt className="t-micro text-faint">{f.k}</dt>
                <dd className="mt-1.5 text-[15px] leading-6 text-ink">{f.v}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </section>
  );
}
