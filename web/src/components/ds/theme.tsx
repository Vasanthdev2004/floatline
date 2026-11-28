"use client";

import { Moon, Sun } from "lucide-react";
import { useSyncExternalStore } from "react";
import { THEME_KEY as KEY, THEME_PAGE as PAGE } from "@/lib/theme-script";
import { cn } from "@/lib/utils";

// Light and dark. The theme is one attribute on <html> (data-theme), set before the first paint by
// THEME_SCRIPT (lib/theme-script.ts) in each layout's <head>, so a visitor who chose light never
// sees a dark flash. Dark is the default; the choice is kept in this browser only (localStorage),
// nothing is sent anywhere.

export type Theme = "dark" | "light";

const read = (): Theme => (document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");

function subscribe(change: () => void) {
  const watch = new MutationObserver(change);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => watch.disconnect();
}

/** The theme now. On the server and during the first client render it is "dark". */
export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, read, () => "dark");
}

export function setTheme(next: Theme) {
  document.documentElement.setAttribute("data-theme", next);
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", PAGE[next]);
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // Private mode or blocked storage: the choice holds for this page only.
  }
}

/** The header's switch: the sun in the dark, the moon in the light. Both icons are in the page and
 *  CSS shows the right one, so the button never flickers while the page hydrates. */
export function ThemeToggle({ className }: { className?: string }) {
  const theme = useTheme();
  const next: Theme = theme === "light" ? "dark" : "light";
  return (
    <button
      type="button"
      onClick={() => setTheme(next)}
      aria-label={`Switch to ${next} mode`}
      title={`Switch to ${next} mode`}
      className={cn("btn-icon relative inline-grid size-8 shrink-0 place-items-center rounded-ctl text-muted", className)}
    >
      <Sun aria-hidden strokeWidth={1.75} className="theme-icon theme-sun size-4" />
      <Moon aria-hidden strokeWidth={1.75} className="theme-icon theme-moon size-4" />
    </button>
  );
}
