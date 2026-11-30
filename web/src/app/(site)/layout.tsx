import { THEME_SCRIPT } from "@/lib/theme-script";
import { shareImage } from "@/lib/share-image";
import type { Metadata, Viewport } from "next";
import "@/styles/globals.css";
import { fontVars } from "@/lib/fonts";
import { PointerLight } from "@/components/ds/pointer-light";
import { RevealOnScroll } from "@/components/ds/reveal";
import { SmoothScroll } from "@/components/ds/smooth-scroll";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  openGraph: { type: "website", images: [shareImage] },
  twitter: { card: "summary_large_image", images: [shareImage] },
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    apple: "/apple-touch-icon.png",
  },
  title: "Floatline: job advances for AI agents with an Agent ID",
  description:
    "A customer locks a job's price in escrow. The agent doing the job can draw part of it in USDT from a team-funded pool, and acceptance repays the pool first.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#0b0e11" };

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={fontVars} data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <PointerLight />
        <SmoothScroll />
        <RevealOnScroll />
      </body>
    </html>
  );
}
