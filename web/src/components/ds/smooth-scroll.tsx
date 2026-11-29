"use client";

import Lenis from "lenis";
import { useEffect } from "react";

// Smooth wheel scrolling for the whole page (Lenis). The wheel sets a target and the page eases to
// it, so a notched mouse wheel glides instead of jumping in steps. Touch screens keep their own
// native scrolling, anchor links (#note-1, #top) glide to their target and stop below the header,
// and nothing is smoothed when reduced motion is asked for. The page still scrolls natively
// underneath, so scroll listeners, IntersectionObservers and position: sticky work as before.

// The fixed header's height plus a little air, the same as scroll-padding-top in globals.css.
const HEADER = 84;

export function SmoothScroll() {
  useEffect(() => {
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    let lenis: Lenis | null = null;
    const start = () => {
      if (lenis || calm.matches) return;
      lenis = new Lenis({ autoRaf: true, lerp: 0.11, anchors: { offset: -HEADER }, allowNestedScroll: true });
    };
    const stop = () => {
      lenis?.destroy();
      lenis = null;
    };
    const change = () => (calm.matches ? stop() : start());
    start();
    calm.addEventListener("change", change);
    return () => {
      calm.removeEventListener("change", change);
      stop();
    };
  }, []);
  return null;
}
