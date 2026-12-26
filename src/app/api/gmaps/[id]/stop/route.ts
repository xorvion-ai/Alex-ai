import { NextRequest, NextResponse } from "next/server";
import { jsonError } from "@/lib/api";
import { stopGmapsJob } from "@/lib/gmaps-jobs";

// STOP from Discover — the worker sees it at its next progress report.
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return NextResponse.json({ job: await stopGmapsJob(Number(id)) });
  } catch (e) {
    return jsonError(e);
  }
}
