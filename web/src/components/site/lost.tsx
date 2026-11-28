"use client";

import { Tide } from "./tide";

// The 404 drawing: the mark with its float off the line. A dashed ring stands where the dot rests on
// every other page; the dot itself, the same dithered sphere as the home page's close, has slipped
// under the line. Decorative, and left out on phones so the links stay near the top.

export function Lost() {
  return (
    <div aria-hidden className="relative hidden h-[180px] w-[300px] md:block">
      <span className="absolute inset-x-0 top-[76px] h-px bg-line-strong" />
      <span className="absolute left-[36px] top-[4px] size-[72px] rounded-full border border-dashed border-line-strong" />
      <div className="absolute left-[170px] top-[84px] size-[92px]">
        <Tide shape="sphere" speed={0.4} />
      </div>
    </div>
  );
}
