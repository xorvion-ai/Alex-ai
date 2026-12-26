import { NextRequest, NextResponse } from "next/server";
import { desc, eq } from "drizzle-orm";
import { jsonError } from "@/lib/api";
import { db, searches } from "@/lib/db";
import { stopStaleSweeps } from "@/lib/sweep";
import { startDriving } from "@/lib/sweep-drive";

// What Discover polls: one sweep's progress (?id=) or the newest one. A running
// sweep whose driver died is picked back up here.
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  try {
    await stopStaleSweeps();
    const id = Number(req.nextUrl.searchParams.get("id"));
    const rows = await db()
      .select()
      .from(searches)
      .where(id ? eq(searches.id, id) : undefined)
      .orderBy(desc(searches.createdAt))
      .limit(1);
    const s = rows[0];
    if (!s) return NextResponse.json({ sweep: null });
    if (s.status === "running" && (!s.leaseUntil || s.leaseUntil < new Date())) {
      await startDriving(req, s.id);
    }
    return NextResponse.json({
      sweep: {
        searchId: s.id,
        label: s.label,
        city: s.city,
        country: s.country,
        status: s.status,
        cursor: s.cursor,
        total: s.queries.length,
        requests: s.requestsUsed,
        scanned: s.scanned,
        added: s.leadsAdded,
        error: s.lastError,
        feed: s.feed ?? [],
        updatedAt: s.updatedAt,
      },
    });
  } catch (e) {
    return jsonError(e);
  }
}
