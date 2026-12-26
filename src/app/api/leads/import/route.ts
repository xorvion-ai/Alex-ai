import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api";
import { CATEGORIES } from "@/lib/categories";
import { COUNTRY_ISO, countryName } from "@/lib/config";
import { normalizeScraperRow, ScraperRow } from "@/lib/leadsource/gmaps";
import { insertLead } from "@/lib/sweep";

// Google Maps leads scraped on the PC (scripts/gmaps.mjs) land here, in small
// batches. An empty `rows` is the runner's pre-flight: it checks the login and
// the country before spending minutes on a scrape, and gets the ISO code back.
const Body = z.object({
  city: z.string().trim().min(1).max(120),
  country: z.string().trim().min(1).max(80),
  /** the business type searched — becomes the lead's category when it is one of Alex's */
  category: z.string().trim().max(60).optional(),
  rows: z.array(z.unknown()).max(50),
});

export const maxDuration = 120;

export async function POST(req: NextRequest) {
  try {
    const parsed = Body.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "bad request" }, { status: 400 });
    const { city, rows } = parsed.data;
    const country = countryName(parsed.data.country);
    if (!country) return NextResponse.json({ error: `unknown country "${parsed.data.country}"` }, { status: 400 });

    const cands = await Promise.all(
      rows.map((r) => {
        const row = ScraperRow.safeParse(r);
        return row.success ? normalizeScraperRow(row.data) : null;
      }),
    );
    // Filed under the type that was searched, like sweep leads, so the leads
    // page's business-type filter finds them; Google's own labels stay in types.
    const cat = CATEGORIES.find((c) => c.id !== "any" && c.id === parsed.data.category?.toLowerCase())?.id;
    const counts = { added: 0, updated: 0, skipped: 0, withEmail: 0 };
    // one at a time: insertLead's cross-source dedup reads before it writes
    for (const c of cands) {
      // no phone and no Instagram/Facebook = nobody to contact — never add those
      const reachable = c && (c.phone || c.socials.length);
      const res = reachable ? await insertLead(cat ? { ...c, category: cat } : c, { city, country }) : "skipped";
      counts[res]++;
      if (res === "added" && c?.email) counts.withEmail++;
    }
    return NextResponse.json({ ok: true, country, iso: COUNTRY_ISO[country], ...counts });
  } catch (e) {
    return jsonError(e);
  }
}
