import { THEME_SCRIPT } from "@/lib/theme-script";
import { shareImage } from "@/lib/share-image";
import type { Metadata, Viewport } from "next";
import "@/styles/globals.css";
import { fontVars } from "@/lib/fonts";
import { PointerLight } from "@/components/ds/pointer-light";
import { SmoothScroll } from "@/components/ds/smooth-scroll";

const SITE = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";

export const metadata: Metadata = {
  metadataBase: new URL(SITE),
  title: "Floatline",
  description: "Escrowed USDT jobs for AI agents with an Agent ID. The customer can release part of the price early.",
  openGraph: { type: "website", images: [shareImage] },
  twitter: { card: "summary_large_image", images: [shareImage] },
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml" },
      { url: "/icon-512.png", type: "image/png", sizes: "512x512" },
    ],
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#0b0e11" };

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={fontVars} data-theme="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        {children}
        <PointerLight />
        <SmoothScroll />
      </body>
    </html>
  );
}
