import { Geist_Mono, Host_Grotesk, Newsreader } from "next/font/google";

// One font setup for every root layout (home, data pages, 404).
// Headlines are Newsreader, an editorial serif whose optical sizes keep it sharp at 64px. Text, buttons
// and every number are Host Grotesk. Labels, hashes and addresses are Geist Mono.
export const display = Newsreader({ subsets: ["latin"], variable: "--font-newsreader", axes: ["opsz"], display: "swap" });
export const sans = Host_Grotesk({ subsets: ["latin"], variable: "--font-host-grotesk", display: "swap" });
export const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono", display: "swap" });
export const fontVars = `${display.variable} ${sans.variable} ${mono.variable}`;
