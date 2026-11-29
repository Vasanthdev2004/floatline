"use client";

import { useEffect } from "react";

// Blocks of the home page rise into place the first time they scroll into view: each block of a
// section (its heading, its figure, its notes) fades up 24px, the blocks that arrive together a
// beat apart. It runs once per block and never on the way back up. Blocks already on screen when
// the page opens are left alone, without JavaScript nothing is hidden, and reduced motion turns it
// off. The CSS is .rv in globals.css.

const BLOCKS = "main > section:not(:first-child) > .wrap > *";
const STAGGER = 90;

export function RevealOnScroll() {
  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || typeof IntersectionObserver === "undefined") return;
    const root = document.documentElement;
    const els = [...document.querySelectorAll<HTMLElement>(BLOCKS)];
    const io = new IntersectionObserver(
      (entries) => {
        const arriving = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        arriving.forEach((e, i) => {
          const el = e.target as HTMLElement;
          el.style.setProperty("--rv-d", `${Math.min(i, 3) * STAGGER}ms`);
          el.setAttribute("data-in", "go");
          io.unobserve(el);
        });
      },
      { rootMargin: "0px 0px -10% 0px" },
    );
    for (const el of els) {
      el.classList.add("rv");
      // on screen already (or above it): shown as it is, no entrance
      if (el.getBoundingClientRect().top < window.innerHeight) el.setAttribute("data-in", "now");
      else io.observe(el);
    }
    root.setAttribute("data-reveal", "");
    return () => {
      io.disconnect();
      root.removeAttribute("data-reveal");
      for (const el of els) {
        el.classList.remove("rv");
        el.removeAttribute("data-in");
      }
    };
  }, []);
  return null;
}
