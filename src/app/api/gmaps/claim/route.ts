import { NextRequest, NextResponse } from "next/server";
import { jsonError } from "@/lib/api";
import { claimGmapsJob } from "@/lib/gmaps-jobs";

// The GitHub worker asks for the next queued scan ({job: null} = nothing to do).
export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    const runUrl = typeof body.runUrl === "string" && body.runUrl.startsWith("https://github.com/") ? body.runUrl : null;
    return NextResponse.json({ job: await claimGmapsJob(runUrl) });
  } catch (e) {
    return jsonError(e);
  }
}
