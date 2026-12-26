import { NextRequest, NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { jsonError } from "@/lib/api";
import { db, gmapsJobs } from "@/lib/db";
import { getGmapsJob } from "@/lib/gmaps-jobs";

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
    // a scan the user stopped stays stopped; only a running one moves
    await db()
      .update(gmapsJobs)
      .set({ ...counts, ...(status ? { status } : {}), ...(error ? { error } : {}), updatedAt: new Date() })
      .where(and(eq(gmapsJobs.id, id), eq(gmapsJobs.status, "running")));
    return NextResponse.json({ job: await getGmapsJob(id) });
  } catch (e) {
    return jsonError(e);
  }
}
