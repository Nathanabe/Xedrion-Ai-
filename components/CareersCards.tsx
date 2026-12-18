"use client";

import type { CareersCards as Cards, CareersJob } from "@/lib/careers-types";

/**
 * Job cards from the hireuo plugin, used under chat answers and in the
 * plugin marketplace card. Each links to the job on hireuo, where
 * people apply.
 */

export function CareersJobList({ jobs }: { jobs: CareersJob[] }) {
  if (!jobs.length) return null;
  return <div className="careers-list">
    {jobs.map((job) => <article className="careers-item" key={job.slug}>
      <div className="careers-item-head">
        <div><strong>{job.title}</strong><span>{job.company}</span></div>
      </div>
      <small className="careers-meta">{[job.location, job.workplaceType !== job.location ? job.workplaceType : "", job.employmentType].filter(Boolean).join(" · ")}</small>
      {job.summary && <p>{job.summary}</p>}
      <div className="careers-actions">
        <small>{job.posted ? "Posted " + job.posted : ""}</small>
        <div><a href={job.url} target="_blank" rel="noreferrer">View & apply ↗</a></div>
      </div>
    </article>)}
  </div>;
}

/** Cards shown under a chat answer that came from the hireuo plugin. */
export default function CareersChatCards({ cards }: { cards: Cards }) {
  const hasJobs = Boolean(cards.jobs?.length);
  if (!hasJobs && !cards.url) return null;
  const link = cards.kind === "applications" ? "Open your applications on hireuo ↗"
    : cards.kind === "saved" ? "Open your saved jobs on hireuo ↗"
    : "See all results on hireuo ↗";
  return <section className="careers-chat-cards" aria-label="Results from hireuo">
    {hasJobs && <div className="careers-chat-heading"><strong>From hireuo</strong>{typeof cards.total === "number" && <small>{cards.total} matching job{cards.total === 1 ? "" : "s"}</small>}</div>}
    {hasJobs && <CareersJobList jobs={cards.jobs || []} />}
    {cards.url && <div className="careers-chat-links"><a href={cards.url} target="_blank" rel="noreferrer">{link}</a></div>}
  </section>;
}