import type { AnchorHTMLAttributes, ButtonHTMLAttributes, ReactNode } from "react";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";

// The site's one button family (the looks are in globals.css under .btn). Two sizes (32px, 40px),
// radius 8. Primary is the yellow one: a lit, slightly domed fill with a soft yellow shadow; on
// hover it lifts 1px, a band of dither dots sweeps across it and its arrow is swapped for a new one
// from the left. Secondary is a dark raised key with a light top edge. Link is text whose underline
// draws in on hover. Every button presses down on click.

export type Variant = "primary" | "secondary" | "link";
export type Size = "sm" | "md";

export function buttonClass(variant: Variant = "primary", size: Size = "md", className?: string) {
  return cn(
    "group/btn btn inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap font-medium select-none",
    "disabled:pointer-events-none disabled:opacity-35",
    variant !== "link" && (size === "sm" ? "h-8 rounded-ctl px-3 text-[13px]" : "h-10 rounded-ctl px-4 text-[14px]"),
    variant === "primary" && "btn-primary",
    variant === "secondary" && "btn-secondary",
    variant === "link" && "btn-link text-[14px] text-muted hover:text-ink",
    className,
  );
}

type Common = { variant?: Variant; size?: Size; arrow?: boolean; external?: boolean; children: ReactNode };

/** The arrow of a button that goes somewhere: on hover it leaves to the right and a new one arrives from the left. */
function Arrow({ variant }: { variant: Variant }) {
  if (variant === "link") {
    return <ArrowRight aria-hidden strokeWidth={1.75} className="size-4 transition-transform duration-200 ease-out group-hover/btn:translate-x-0.5" />;
  }
  const swap = "size-3.5 transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]";
  return (
    <span
      aria-hidden
      className={cn("relative -mr-1 grid size-[22px] place-items-center overflow-hidden rounded-[6px]", variant === "primary" ? "bg-black/[0.12]" : "bg-ink/[0.08]")}
    >
      <ArrowRight strokeWidth={2} className={cn(swap, "group-hover/btn:translate-x-[160%] group-focus-visible/btn:translate-x-[160%]")} />
      <ArrowRight strokeWidth={2} className={cn(swap, "absolute -translate-x-[160%] group-hover/btn:translate-x-0 group-focus-visible/btn:translate-x-0")} />
    </span>
  );
}

function Inner({ variant, arrow, external, children }: { variant: Variant; arrow?: boolean; external?: boolean; children: ReactNode }) {
  return (
    <>
      {variant === "link" ? <span className="link-draw">{children}</span> : children}
      {arrow ? <Arrow variant={variant} /> : null}
      {external ? (
        <ArrowUpRight aria-hidden strokeWidth={1.75} className="size-3.5 transition-transform duration-200 ease-out group-hover/btn:-translate-y-px group-hover/btn:translate-x-px" />
      ) : null}
    </>
  );
}

/** A link styled as a button. `arrow` only on a primary that goes to another page; `external` for links off the site. */
export function Button({ variant = "primary", size = "md", arrow, external, className, children, ...rest }: Common & AnchorHTMLAttributes<HTMLAnchorElement>) {
  const ext = external ? { target: "_blank", rel: "noreferrer" } : {};
  return (
    <a className={buttonClass(variant, size, className)} {...ext} {...rest}>
      <Inner variant={variant} arrow={arrow} external={external}>
        {children}
      </Inner>
    </a>
  );
}

/** A real <button> with the same look (steppers, segmented controls, form actions). */
export function ActionButton({ variant = "secondary", size = "md", arrow, className, children, type = "button", ...rest }: Common & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type={type} className={buttonClass(variant, size, className)} {...rest}>
      <Inner variant={variant} arrow={arrow}>
        {children}
      </Inner>
    </button>
  );
}

/** A 28px icon-only control (copy, external link). Grey; on hover a raised key in ink; it presses in on click. */
export const iconButtonClass =
  "btn-icon relative inline-grid size-7 shrink-0 place-items-center rounded-ctl text-faint";
