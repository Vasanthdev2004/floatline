import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * The shared-element name a job's price carries, so moving from a list to the job's page (a
 * cross-document view transition, globals.css) carries the price into the page's title instead of
 * cutting. One name per job, so only that job's price moves.
 */
export function jobPriceMorph(jobId: string): { viewTransitionName: string } {
  return { viewTransitionName: `job-${jobId.toLowerCase()}` };
}
