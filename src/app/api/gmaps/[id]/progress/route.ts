import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { jsonError } from "@/lib/api";
import { db, gmapsJobs } from "@/lib/db";
import { dispatchGmapsWorker, getGmapsJob } from "@/lib/gmaps-jobs";

/** A blocked or failed scan gets this many tries, each on a fresh GitHub machine (new IP). */
const GMAPS_MAX_TRIES = 3;

// The worker's heartbeat: running totals, and the final status (+ reason on
// error). The reply carries the job, so the worker learns of a STOP here.
const Body = z.object({
  done: z.number().int().min(0),
  listings: z.number().int().min(0),
  added: z.number().int().min(0),
  withEmail: z.number().int().min(0),
  status: z.enum(["running", "complete", "error"]).optional(),
  error: z.string().max(500).optional(),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const id = Number((await params).id);
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
    const { status, error, ...counts } = parsed.data;
    let next: { status?: "running" | "complete" | "error" | "queued"; error?: string; attempts?: number } = {
      ...(status ? { status } : {}),
      ...(error ? { error } : {}),
    };
    if (status === "error") {
      const job = await getGmapsJob(id);
      if (job && job.status === "running") {
        const tries = job.attempts + 1;
        const why = error ?? "unknown error";
        const cat = job.categories[counts.done] ?? job.categories[0];
        next =
          tries < GMAPS_MAX_TRIES
            ? { status: "queued", attempts: tries, error: `try ${tries}/${GMAPS_MAX_TRIES} failed (${why}) — retrying on a fresh GitHub machine` }
            : {
                status: "error",
                attempts: tries,
                error: `${why} — failed ${tries} times. Run it on your PC: npm run gmaps -- "${cat}" "${job.city}, ${job.country}"`,
              };
      }
    }
    // a scan the user stopped stays stopped; only a running one moves
    await db()
      .update(gmapsJobs)
      .set({ ...counts, ...next, updatedAt: new Date() })
      .where(and(eq(gmapsJobs.id, id), eq(gmapsJobs.status, "running")));
    // a retry needs a fresh machine — start one now rather than at GitHub's next schedule
    if (next.status === "queued") await dispatchGmapsWorker();
    return NextResponse.json({ job: await getGmapsJob(id) });
  } catch (e) {
    return jsonError(e);
  }
}
