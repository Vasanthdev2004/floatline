"use client";

import { Dithering } from "@paper-design/shaders-react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// The brand ground: a one-colour dithered field in the accent yellow. As a wave it is the "float
// line", the level of the pool; as a sphere it is the dot of the mark. It is drawn by one WebGL
// shader (Paper Shaders) and only moves while it is on screen, the visitor has not paused it and
// reduced motion is not asked for. Without WebGL the CSS fallback behind it shows instead.

type Shape = "wave" | "sphere" | "warp" | "ripple" | "simplex" | "swirl";

export function Tide({
  shape = "wave",
  paused = false,
  className,
  scale = 1,
  offsetX = 0,
  offsetY = 0,
  px = 2,
  speed = 0.3,
  color = "#f0b90b",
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
      <Dithering
        style={{ width: "100%", height: "100%" }}
        colorBack="#00000000"
        colorFront={color}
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
    </div>
  );
}
