import { after } from "next/server";
import { claimSweepLease, driveSweep } from "@/lib/sweep";

/**
 * Drive a sweep on the server, after the response has gone — so it keeps going
 * when the phone that started it is closed. Each invocation steps for a few
 * minutes, then calls /api/sweep/run to hand over to a fresh one (with the
 * same session cookie, which the proxy requires). Returns false if another
 * invocation is already driving it.
 */
export async function startDriving(req: Request, searchId: number): Promise<boolean> {
  if (!(await claimSweepLease(searchId))) return false;
  const cookie = req.headers.get("cookie") ?? "";
  const next = new URL("/api/sweep/run", req.url);
  after(async () => {
    const more = await driveSweep(searchId);
    if (!more) return;
    // the next invocation answers at once and does its work in its own after()
    // A failed handover is not fatal: the lease expires, and the next status
    // poll (or stopStaleSweeps after 15 min, with a reason) takes over.
    const res = await fetch(next, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ searchId }),
    }).catch((e: unknown) => e);
    if (!(res instanceof Response) || !res.ok) {
      console.error(`sweep ${searchId}: handover failed`, res instanceof Response ? res.status : res);
    }
  });
  return true;
}
