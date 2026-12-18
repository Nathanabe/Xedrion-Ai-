import "server-only";

import { parseCareersJobs } from "@/lib/careers-parse";
import type { CareersJob } from "@/lib/careers-types";

/**
 * Reads open jobs from the public Xedruo Careers website, the same page anyone
 * can open at https://hireuo.xedruo.com/jobs?q=…&location=…. No API key and no
 * changes on the Careers side: Xedrion fetches the page over the web and reads
 * the job listings from it. Never import this from browser code.
 */

const DEFAULT_ORIGIN = "https://hireuo.xedruo.com";
const TIMEOUT_MS = 12_000;

export type { CareersJob };

export type JobSearch = {
  q?: string;
  location?: string | null;
  workplace?: "remote" | "hybrid" | "onsite" | null;
  type?: "full_time" | "part_time" | "contract" | "internship" | "freelance" | "temporary" | null;
};

export type JobSearchResult = { ok: true; jobs: CareersJob[]; url: string } | { ok: false; error: string; url: string };

const EMPLOYMENT_LABELS: Record<string, string> = {
  full_time: "Full-time", part_time: "Part-time", contract: "Contract",
  internship: "Internship", temporary: "Temporary", freelance: "Freelance",
};
const WORKPLACE_LABELS: Record<string, string> = { remote: "Remote", hybrid: "Hybrid", onsite: "On-site" };

/** Where Xedruo Careers lives. */
export function careersOrigin(): string {
  return (process.env.XEDRUO_CAREERS_ORIGIN?.trim() || DEFAULT_ORIGIN).replace(/\/+$/, "");
}

/** The public Xedruo Careers search page for these filters, as a person would open it. */
export function careersSearchUrl(search: JobSearch): string {
  const url = new URL("/jobs", careersOrigin());
  if (search.q?.trim()) url.searchParams.set("q", search.q.trim().slice(0, 100));
  if (search.location?.trim()) url.searchParams.set("location", search.location.trim().slice(0, 100));
  // The page has one "type" filter: an employment type, or "Remote".
  if (search.type) url.searchParams.set("type", EMPLOYMENT_LABELS[search.type]);
  else if (search.workplace === "remote") url.searchParams.set("type", "Remote");
  return url.toString();
}

export async function searchCareersJobs(search: JobSearch): Promise<JobSearchResult> {
  const url = careersSearchUrl(search);
  let html: string;
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "text/html" },
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    html = await response.text();
  } catch (error) {
    console.error("Xedruo Careers jobs page could not be read:", error instanceof Error ? error.message : error);
    return { ok: false, error: "Xedruo Careers is temporarily unavailable. Please try again later.", url };
  }

  let jobs = parseCareersJobs(html, careersOrigin());
  // The page can only filter "Remote"; narrow hybrid/on-site (or remote plus a job type) here.
  const workplace = search.workplace ? WORKPLACE_LABELS[search.workplace].toLowerCase() : "";
  if (workplace) jobs = jobs.filter((job) => job.workplaceType.toLowerCase() === workplace || job.location.toLowerCase() === workplace);
  return { ok: true, jobs, url };
}