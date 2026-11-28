"use client";

import { useEffect } from "react";

// One listener for the whole page: it tells the card (or lit ground) under the pointer where the
// pointer is, through --mx and --my, and marks it with data-lit. The CSS in globals.css does the
// rest (a light along the card's edge, dots that come up under the pointer). Nothing runs on touch
// screens, and reduced motion only removes the easing.

const TARGET = ".card, .spot";

export function PointerLight() {
  useEffect(() => {
    if (!window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    let frame = 0;
    let event: PointerEvent | null = null;
    let lit: HTMLElement[] = [];

    const apply = () => {
      frame = 0;
      const start = event?.target instanceof Element ? event.target.closest<HTMLElement>(TARGET) : null;
      // The card under the pointer and every card it sits in, so a window on a stage lights both.
      const now: HTMLElement[] = [];
      for (let el = start; el; el = el.parentElement?.closest<HTMLElement>(TARGET) ?? null) now.push(el);
      for (const el of lit) if (!now.includes(el)) el.removeAttribute("data-lit");
      for (const el of now) {
        const r = el.getBoundingClientRect();
        el.style.setProperty("--mx", `${(event!.clientX - r.left).toFixed(1)}px`);
        el.style.setProperty("--my", `${(event!.clientY - r.top).toFixed(1)}px`);
        el.setAttribute("data-lit", "");
      }
      lit = now;
    };
    const move = (e: PointerEvent) => {
      event = e;
      if (!frame) frame = requestAnimationFrame(apply);
    };
    const leave = () => {
      for (const el of lit) el.removeAttribute("data-lit");
      lit = [];
    };

    document.addEventListener("pointermove", move, { passive: true });
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      document.removeEventListener("pointermove", move);
      document.documentElement.removeEventListener("pointerleave", leave);
      if (frame) cancelAnimationFrame(frame);
      leave();
    };
  }, []);
  return null;
}
