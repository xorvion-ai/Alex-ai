import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api";
import { CATEGORIES } from "@/lib/categories";
import { countryName } from "@/lib/config";
import { db, gmapsJobs } from "@/lib/db";
import { dispatchGmapsWorker, getGmapsJob, hasQueuedGmapsJob, noteDispatch } from "@/lib/gmaps-jobs";

// GET ?id= one scan (or the newest) · ?queued=1 is anything waiting · POST queue a new one.
export async function GET(req: NextRequest) {
  try {
    if (req.nextUrl.searchParams.get("queued")) return NextResponse.json({ queued: await hasQueuedGmapsJob() });
    const id = Number(req.nextUrl.searchParams.get("id")) || undefined;
    return NextResponse.json({ job: await getGmapsJob(id) });
  } catch (e) {
    return jsonError(e);
  }
}

const Body = z.object({
  city: z.string().trim().min(1).max(120),
  country: z.string().trim().min(1).max(80),
  categories: z.array(z.string()).min(1).max(6),
});

export async function POST(req: NextRequest) {
  try {
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "city, country and 1–6 business types are needed" }, { status: 400 });
    const country = countryName(parsed.data.country);
    if (!country) return NextResponse.json({ error: "pick a country" }, { status: 400 });
    const ids = new Set(CATEGORIES.filter((c) => c.id !== "any").map((c) => c.id));
    const categories = parsed.data.categories.filter((c) => ids.has(c));
    if (!categories.length) return NextResponse.json({ error: "google maps needs a business type, not “any”" }, { status: 400 });
    const rows = await db().insert(gmapsJobs).values({ city: parsed.data.city, country, categories }).returning();
    await noteDispatch(rows[0].id, await dispatchGmapsWorker());
    return NextResponse.json({ job: await getGmapsJob(rows[0].id) });
  } catch (e) {
    return jsonError(e);
  }
}
