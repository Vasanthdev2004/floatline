"use client";

import { Dithering } from "@paper-design/shaders-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";

// The brand ground: a one-colour dithered field in the accent colour (the --color-accent token). As a wave it is the "float
// line", the level of the pool; as a sphere it is the dot of the mark. It is drawn by one WebGL
// shader (Paper Shaders) and only moves while it is on screen, the visitor has not paused it and
// reduced motion is not asked for. In a browser without WebGL a still of the same dots, drawn in
// CSS (.tide-still), stands in for it.

type Shape = "wave" | "sphere" | "warp" | "ripple" | "simplex" | "swirl";

// Whether this browser can draw the shader. Asked once: a throwaway canvas is given a WebGL 2
// context, and the context is released straight away so it does not count against the page's few.
let webgl: boolean | undefined;
function hasWebgl() {
  if (webgl === undefined) {
    try {
      const gl = document.createElement("canvas").getContext("webgl2");
      webgl = !!gl;
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    } catch {
      webgl = false;
    }
  }
  return webgl;
}
const never = () => () => {};

// The shader takes a colour string, not a CSS variable, so the accent token is read once and kept.
const ACCENT = "#f0b90b";
let accentToken: string | undefined;
function readAccent() {
  if (accentToken === undefined) {
    accentToken = getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim() || ACCENT;
  }
  return accentToken;
}

export function Tide({
  shape = "wave",
  paused = false,
  className,
  scale = 1,
  offsetX = 0,
  offsetY = 0,
  px = 2,
  speed = 0.3,
  color,
}: {
  shape?: Shape;
  paused?: boolean;
  className?: string;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  px?: number;
  speed?: number;
  color?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [live, setLive] = useState(false);
  const accent = useSyncExternalStore(never, readAccent, () => ACCENT);
  // the server and the first client render assume WebGL, so the markup matches; the answer follows
  const canDraw = useSyncExternalStore(never, hasWebgl, () => true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
    let seen = false;
    const set = () => setLive(seen && !calm.matches);
    const io = new IntersectionObserver(
      ([e]) => {
        seen = e.isIntersecting;
        set();
      },
      { rootMargin: "120px" },
    );
    io.observe(el);
    calm.addEventListener("change", set);
    return () => {
      io.disconnect();
      calm.removeEventListener("change", set);
    };
  }, []);

  return (
    <div ref={ref} aria-hidden className={cn("pointer-events-none absolute inset-0", className)}>
      {canDraw ? (
        <Dithering
          style={{ width: "100%", height: "100%" }}
          colorBack="#00000000"
          colorFront={color ?? accent}
          shape={shape}
          type="4x4"
          size={px}
          scale={scale}
          offsetX={offsetX}
          offsetY={offsetY}
          speed={live && !paused ? speed : 0}
          frame={42000}
          maxPixelCount={1920 * 1080}
        />
      ) : (
        <div className="tide-still" data-shape={shape === "sphere" ? "sphere" : "wave"} />
      )}
    </div>
  );
}
