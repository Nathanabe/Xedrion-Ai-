import "server-only";

import { verifyUser } from "@/lib/auth-server";
import { careersOrigin, searchCareersJobs } from "@/lib/careers-client";
import type { CareersCards, CareersJob } from "@/lib/careers-types";
import { detectCareersIntent } from "@/lib/careers-intent";
import { isCareersPluginAdded } from "@/lib/careers-plugin";

/**
 * Chat answers from Xedruo Careers. Runs ONLY for signed-in accounts that have
 * added the Xedruo Careers plugin in the plugin marketplace; for everyone else
 * getCareersChatContext returns null and chat behaves exactly as before.
 * Jobs come from the public Xedruo Careers jobs page, read over the web.
 */

type EvidenceSource = { title: string; url: string; snippet?: string; datePublished?: string };

export type { CareersCards };

export type CareersChatContext = {
  sources: EvidenceSource[];
  instructions: string;
  cards: CareersCards;
};

type CareersIntent = NonNullable<ReturnType<typeof detectCareersIntent>>;

const SHOWN = 8;

const BASE_INSTRUCTIONS =
  "XEDRUO CAREERS PLUGIN: The user added the Xedruo Careers plugin, so job listings come from the Xedruo Careers website (hireuo.xedruo.com). " +
  "Use only the Xedruo Careers evidence for jobs and companies; never invent any. " +
  "Job cards with links are shown directly below your answer, so do not list URLs. Applying happens on Xedruo Careers. Keep the answer short.";

const FORCED_NOTE =
  " The user addressed @hireuo directly. If their message is not about jobs or applications, say in one sentence that you can look up jobs and point to applications and saved jobs.";

function jobEvidence(job: CareersJob): EvidenceSource {
  return {
    title: `Job: ${job.title} at ${job.company}`,
    url: job.url,
    snippet: [job.location, job.workplaceType, job.employmentType, job.posted && "Posted " + job.posted].filter(Boolean).join(" · ") + ". " + job.summary,
  };
}

export async function getCareersChatContext(
  request: Request,
  query: string,
  options: { force?: boolean } = {},
): Promise<CareersChatContext | null> {
  const detected = detectCareersIntent(query);
  const intent: CareersIntent | null = detected ?? (options.force ? ({ kind: "search", q: "" } as CareersIntent) : null);
  if (!intent) return null;
  const forcedNote = !detected && options.force ? FORCED_NOTE : "";

  const user = await verifyUser(request).catch(() => null);
  if (!user || !await isCareersPluginAdded(user.userId)) return null;

  // Applications and saved jobs are private to the person's Careers account; point them there.
  if (intent.kind !== "search") {
    const url = careersOrigin() + (intent.kind === "applications" ? "/candidate/applications" : "/candidate/saved-jobs");
    return {
      sources: [],
      instructions: BASE_INSTRUCTIONS + ` The user asked about their ${intent.kind === "applications" ? "job applications" : "saved jobs"}. ` +
        "Xedrion can't see those; they are on the user's Xedruo Careers account. Say so in one sentence and point to the link below.",
      cards: { kind: intent.kind, url },
    };
  }

  const search = { q: intent.q, location: intent.location, workplace: intent.workplace, type: intent.type };
  let result = await searchCareersJobs(search);
  let broadened = false;
  // Nothing for those exact words: show what is open for the same place/type instead.
  if (result.ok && !result.jobs.length && intent.q && (intent.location || intent.workplace || intent.type)) {
    const wider = await searchCareersJobs({ ...search, q: "" });
    if (wider.ok && wider.jobs.length) { result = wider; broadened = true; }
  }
  if (!result.ok) {
    return {
      sources: [],
      instructions: BASE_INSTRUCTIONS + " Xedruo Careers could not be reached right now. Tell the user briefly and suggest trying again shortly or opening Xedruo Careers; do not guess." + forcedNote,
      cards: { kind: "search", url: result.url },
    };
  }

  const jobs = result.jobs.slice(0, SHOWN);
  return {
    sources: jobs.map(jobEvidence),
    instructions: BASE_INSTRUCTIONS + " The user is looking for jobs. " +
      (jobs.length
        ? (broadened ? "No jobs matched all of their words, so these are other open jobs for the same place or type; say so. " : "") +
          `Xedruo Careers lists ${result.jobs.length} matching open job(s); ${jobs.length} are shown below. Briefly point out the best matches.`
        : "Xedruo Careers has no open jobs matching this right now. Say so plainly and suggest a broader search.") + forcedNote,
    cards: { kind: "search", jobs, total: result.jobs.length, url: result.url },
  };
}
