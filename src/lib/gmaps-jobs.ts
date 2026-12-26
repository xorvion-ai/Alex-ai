// Google Maps scans queued from Discover, run by the GitHub Actions worker
// (.github/workflows/gmaps.yml → scripts/gmaps.mjs --worker), which polls
// every ~5 minutes, claims the oldest queued job and reports progress here.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, gmapsJobs } from "@/lib/db";

export type GmapsJobRow = typeof gmapsJobs.$inferSelect;

/** A scan whose worker went quiet, or that nobody picked up, is not "running". */
export async function expireGmapsJobs(): Promise<void> {
  const d = db();
  await d
    .update(gmapsJobs)
    .set({ status: "error", error: "the GitHub worker stopped responding (20 min without progress)", updatedAt: new Date() })
    .where(and(eq(gmapsJobs.status, "running"), sql`${gmapsJobs.updatedAt} < now() - interval '20 minutes'`));
  // Queued scans wait behind a running one (each can take an hour), so only
  // call a scan abandoned when nothing is running and it has waited an hour.
  await d
    .update(gmapsJobs)
    .set({ status: "error", error: "no GitHub worker picked it up within an hour — check the repo's Actions tab", updatedAt: new Date() })
    .where(
      and(
        eq(gmapsJobs.status, "queued"),
        sql`${gmapsJobs.updatedAt} < now() - interval '60 minutes'`,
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
