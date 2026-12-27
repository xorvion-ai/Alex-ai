// Google Maps scans queued from Discover, run by the GitHub Actions worker
// (.github/workflows/gmaps.yml → scripts/gmaps.mjs --worker), which polls
// every ~5 minutes, claims the oldest queued job and reports progress here.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, gmapsJobs } from "@/lib/db";
import { guard, spend } from "@/lib/quota";

const GMAPS_WORKFLOW = "gmaps.yml";
/** GitHub runs a public repo's "every 5 min" schedule only every few hours, so a queued scan waits up to this long. */
const QUEUED_EXPIRY = "7 hours";

/**
 * Start the GitHub worker now instead of waiting for its schedule.
 * Returns why it could not (shown in Discover), or null when started.
 */
export async function dispatchGmapsWorker(): Promise<string | null> {
  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) return "waiting for GitHub's schedule (can take a few hours) — set GITHUB_DISPATCH_TOKEN to start at once";
  const repo = process.env.GITHUB_REPO || "xorvion-ai/Alex-ai";
  try {
    await guard("github");
    const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${GMAPS_WORKFLOW}/dispatches`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      body: JSON.stringify({ ref: "main" }),
    });
    await spend("github");
    if (!r.ok) {
      console.error(`gmaps dispatch → ${r.status} ${(await r.text()).slice(0, 200)}`);
      return `GitHub refused to start the worker (${r.status}) — waiting for its schedule; check GITHUB_DISPATCH_TOKEN`;
    }
    return null;
  } catch (e) {
    console.error("gmaps dispatch failed", e);
    return "could not reach GitHub — waiting for its schedule (can take a few hours)";
  }
}

/** Queue-side note on a job when the worker could not be started directly. */
export async function noteDispatch(id: number, note: string | null): Promise<void> {
  if (!note) return;
  await db().update(gmapsJobs).set({ error: note }).where(and(eq(gmapsJobs.id, id), eq(gmapsJobs.status, "queued")));
}

export type GmapsJobRow = typeof gmapsJobs.$inferSelect;

/** A scan whose worker went quiet, or that nobody picked up, is not "running". */
export async function expireGmapsJobs(): Promise<void> {
  const d = db();
  await d
    .update(gmapsJobs)
    .set({ status: "error", error: "the GitHub worker stopped responding (20 min without progress)", updatedAt: new Date() })
    .where(and(eq(gmapsJobs.status, "running"), sql`${gmapsJobs.updatedAt} < now() - interval '20 minutes'`));
  // Queued scans wait behind a running one, or for GitHub's slow schedule, so
  // only call a scan abandoned when nothing is running and it has waited long.
  await d
    .update(gmapsJobs)
    .set({ status: "error", error: `no GitHub worker picked it up within ${QUEUED_EXPIRY} — check the repo's Actions tab`, updatedAt: new Date() })
    .where(
      and(
        eq(gmapsJobs.status, "queued"),
        sql`${gmapsJobs.updatedAt} < now() - ${QUEUED_EXPIRY}::interval`,
        sql`not exists (select 1 from gmaps_jobs r where r.status = 'running')`,
      ),
    );
}

/** Is any scan waiting? (the worker's cheap 5-minute check) */
export async function hasQueuedGmapsJob(): Promise<boolean> {
  await expireGmapsJobs();
  const rows = await db().select({ id: gmapsJobs.id }).from(gmapsJobs).where(eq(gmapsJobs.status, "queued")).limit(1);
  return rows.length > 0;
}

export async function getGmapsJob(id?: number): Promise<GmapsJobRow | null> {
  await expireGmapsJobs();
  const rows = await db()
    .select()
    .from(gmapsJobs)
    .where(id ? eq(gmapsJobs.id, id) : undefined)
    // the last one that changed — a scan that just failed or is retrying shows up in Discover
    .orderBy(desc(gmapsJobs.updatedAt), desc(gmapsJobs.id))
    .limit(1);
  return rows[0] ?? null;
}

/** Atomically hand the oldest queued scan to one worker. */
export async function claimGmapsJob(runUrl: string | null): Promise<GmapsJobRow | null> {
  await expireGmapsJobs();
  const res = await db().execute(sql`
    update gmaps_jobs set status = 'running', started_at = now(), updated_at = now(), run_url = ${runUrl}
    where id = (select id from gmaps_jobs where status = 'queued' order by id limit 1 for update skip locked)
    returning id`);
  const id = (res.rows[0] as { id?: number } | undefined)?.id;
  return id ? getGmapsJob(id) : null;
}

export async function stopGmapsJob(id: number): Promise<GmapsJobRow | null> {
  await db()
    .update(gmapsJobs)
    .set({ status: "stopped", error: "stopped by you", updatedAt: new Date() })
    .where(and(eq(gmapsJobs.id, id), inArray(gmapsJobs.status, ["queued", "running"])));
  return getGmapsJob(id);
}
