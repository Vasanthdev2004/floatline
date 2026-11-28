import { Geist, Geist_Mono } from "next/font/google";

// One font setup for every root layout (home, data pages, 404).
export const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans", display: "swap" });
export const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });
export const fontVars = `${sans.variable} ${mono.variable}`;
