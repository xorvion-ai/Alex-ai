import { NextRequest, NextResponse } from "next/server";
import { jsonError } from "@/lib/api";
import { startDriving } from "@/lib/sweep-drive";

// Start (or carry on) driving a sweep on the server. Answers immediately; the
// stepping happens in after(), for up to maxDuration.
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  try {
    const { searchId } = await req.json();
    const driving = await startDriving(req, Number(searchId));
    return NextResponse.json({ ok: true, driving }, { status: 202 });
  } catch (e) {
    return jsonError(e);
  }
}
