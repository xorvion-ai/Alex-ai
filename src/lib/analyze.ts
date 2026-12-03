// AI deep analysis — one structured Gemini call per lead (quota-guarded).

import { google } from "@ai-sdk/google";
import { generateObject } from "ai";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { GEMINI_MODEL, QUOTA_LIMITS } from "@/lib/config";
import { analyses, db, leads } from "@/lib/db";
import { canSpend, getUsage, guard, spend } from "@/lib/quota";
import { getSettings } from "@/lib/settings";
import {
  googleLookupBusiness,
  googlePlaceReviews,
  GoogleReview,
  isClosed,
  normalizeGooglePlace,
} from "@/lib/leadsource/google";
import { digitsPhone, isLiveWebsite, metresApart } from "@/lib/leadsource/types";
import { verifyLead } from "@/lib/verify";
import { trashLead } from "@/lib/trash";
import { skipLead } from "@/lib/skip";

// Reviews are a nice-to-have: only spend Places quota on them while usage is
// comfortably low, so sweeps always keep priority on the free tier.
async function googleReviewsAllowed(): Promise<boolean> {
  const used = await getUsage("google_places");
  return (
    used < QUOTA_LIMITS.google_places.limit * 0.7 &&
    (await canSpend("google_places"))
  );
}

/**
 * What Google says about a non-Google lead today: should it still be a lead,
 * and what did we learn about it?
 *
 *  drop  — Maps says temporarily/permanently closed, or it has a real, live
 *          website. Either way it is not a prospect.
 *  patch — fields worth keeping: rating, reviews, hours, and the exact Maps
 *          link (an OSM row has none of those).
 *
 * Silent no-op when Places quota is tight or the lookup finds nothing.
 */
async function googleFreshness(lead: typeof leads.$inferSelect): Promise<{
  drop: boolean;
  site?: string | null;
  status?: string;
  patch?: Partial<typeof leads.$inferInsert>;
}> {
  // Runs right up to the Guardian's stop. Quitting earlier (it used to stop at
  // 80%) only meant the last stretch of a month's sweeps came in unverified.
  if (!(await canSpend("google_places", 2))) {
    return { drop: false };
  }
  const phone = lead.phoneIntl || lead.phone;
  let p: Awaited<ReturnType<typeof googleLookupBusiness>> = null;
  try {
    p = await googleLookupBusiness({
      phone,
      name: lead.name,
      near: lead.address ?? [lead.city, lead.country].filter(Boolean).join(", "),
    });
  } catch {
    return { drop: false };
  }
  if (!p) return { drop: false };

  // Same phone, or the same spot — a namesake in another suburb must never get
  // this lead deleted.
  const samePhone =
    !!phone &&
    digitsPhone(p.nationalPhoneNumber ?? p.internationalPhoneNumber)?.slice(-9) ===
      digitsPhone(phone)?.slice(-9);
  const apart = metresApart(lead, {
    lat: p.location?.latitude ?? null,
    lng: p.location?.longitude ?? null,
  });
  if (!samePhone && !(apart != null && apart <= 250)) return { drop: false };

  if (isClosed(p)) return { drop: true, status: String(p.businessStatus).toLowerCase() };

  const g = normalizeGooglePlace(p, null);
  // instagram.com / facebook.com / sites.google.com are social_only — the lead
  // stays. A real domain only counts when the link actually loads.
  if (g.websiteStatus === "has_site" && (await isLiveWebsite(p.websiteUri))) {
    return { drop: true, site: p.websiteUri };
  }
  return {
    drop: false,
    patch: {
      rating: g.rating,
      reviewCount: g.reviewCount,
      hours: g.hours,
      mapsUri: g.mapsUri,
      lastRefreshedAt: new Date(),
    },
  };
}

const AnalysisSchema = z.object({
  score: z.number().min(0).max(100).describe("How likely this business is to buy a website (0-100)"),
  reasoning: z.string().describe("2-3 sentences: why this score, citing concrete signals"),
  businessProfile: z
    .string()
    .describe("Plain-language summary of the business and what customers say, 2-4 sentences"),
  sitePlan: z.object({
    contentAngle: z.string().describe("Content/selling angle for THEIR future website, 2-3 sentences"),
    sellingPoints: z.array(z.string()).min(2).max(5).describe("Arguments to convince the owner to buy a website"),
    suggestedPages: z.array(z.string()).min(3).max(7).describe("Page names for their website"),
  }),
  outreach: z.object({
    localLanguageLabel: z
      .string()
      .describe("The local language's own name in its own script, uppercase-ish label, e.g. हिन्दी or ESPAÑOL"),
    whatsappEn: z.string().describe("First-contact WhatsApp message in English, warm, specific, < 90 words"),
    whatsappLocal: z.string().describe("Same message in the lead's local language"),
    callScript: z.array(z.string()).min(4).max(6).describe("Numbered phone call script steps"),
    bestCallWindow: z.string().describe("Best time window to call, derived from opening hours, short"),
  }),
});

export type AnalysisResult = z.infer<typeof AnalysisSchema>;

export type AnalyzeOutcome = { score: number; dropped?: boolean; foundSite?: string };

export async function analyzeLead(leadId: number): Promise<AnalyzeOutcome> {
  const d = db();
  const rows = await d.select().from(leads).where(eq(leads.id, leadId));
  let lead = rows[0];
  if (!lead) throw new Error("Lead not found");

  // Leads that came from OSM or TomTom are only as fresh as those datasets,
  // which lag Google by years: a shop that closed or finally built a website is
  // still listed there as a prospect. Ask Google about it before spending a
  // Gemini call, so stale rows leave the list as they are worked. Quota-capped
  // the same way as the sweep's cross-check.
  if (lead.source !== "google") {
    const verdict = await googleFreshness(lead);
    if (verdict.drop) {
      await trashLead(lead, "has_website", verdict.site ?? null);
      await skipLead(lead, verdict.site ? "has_website" : "deleted");
      await d.delete(leads).where(eq(leads.id, leadId));
      return {
        score: lead.score ?? 0,
        dropped: true,
        foundSite: verdict.site ?? `closed on Google Maps (${verdict.status})`,
      };
    }
    if (verdict.patch) {
      await d.update(leads).set(verdict.patch).where(eq(leads.id, leadId));
      lead = { ...lead, ...verdict.patch };
    }
  }

  // Auto web-verification, folded into analysis so the operator never has to
  // click "Verify on web" per lead. Runs only the first time (verifiedNoWebsite
  // still null), only with a Tavily key, and only while Tavily's monthly free
  // budget is comfortable. Best-effort: a verify failure never blocks analysis.
  let foundSite: string | null = null;
  if (
    lead.verifiedNoWebsite == null &&
    process.env.TAVILY_API_KEY &&
    (await canSpend("tavily"))
  ) {
    try {
      const v = await verifyLead(leadId, { deleteWhenFound: false });
      foundSite = v.foundSite;
      lead = { ...lead, verifiedNoWebsite: v.verifiedNoWebsite, socials: v.socials };
    } catch {
      // verification is best-effort — proceed to analysis regardless
    }
  }

  // If the web check proved the business actually HAS a real website it is not a
  // lead at all, so it is DELETED outright — no Gemini spend, no hidden bucket,
  // no confirmation prompt (Sumit's call, 2026-08-10).
  if (foundSite) {
    await trashLead(lead, "has_website", foundSite);
    await skipLead(lead, "has_website");
    await d.delete(leads).where(eq(leads.id, leadId));
    return { score: lead.score ?? 0, dropped: true, foundSite };
  }

  await guard("gemini");

  // Pull up to 5 reviews for Google leads when Places quota comfortably allows it.
  let reviews: GoogleReview[] = [];
  if (lead.source === "google" && (await googleReviewsAllowed())) {
    try {
      reviews = await googlePlaceReviews(lead.sourceId);
    } catch {
      reviews = [];
    }
  }

  const s = await getSettings();
  const prompt = [
    "You are the analysis engine of Alex.ai, a tool that finds businesses with no website — from one-person shops to large companies — so the operator (a web designer) can sell them one. Pitch to the business's size: a simple, affordable site for a small shop; a fuller professional site for a larger company.",
    "Analyze this business and produce the structured result.",
    "",
    "Scoring guide: high rating + many reviews + no web presence = strong (80-100). Decent but moderate signals = 60-79. Weak activity, low rating, or unlikely to see value = below 60. OSM/TomTom leads without ratings: judge from category, address completeness, phone presence; cap at 75 unless other signals are strong.",
    "Outreach rules: mention concrete details (review count, rating, what customers praise) when available; never invent numbers that are not in the data. Friendly, zero pressure, offer a free demo. The local language: infer from the country/address" + (lead.languageHint ? ` (hint: ${lead.languageHint})` : "") + `; if truly ambiguous use ${s.fallbackLanguage}.`,
    "Best call window: infer from opening hours (avoid rush hours for restaurants, mid-morning for services); if hours unknown, suggest a sensible default for the category.",
    "",
    "BUSINESS DATA:",
    JSON.stringify(
      {
        name: lead.name,
        category: lead.category ?? lead.types?.[0] ?? null,
        types: lead.types,
        address: lead.address,
        area: lead.area,
        city: lead.city,
        country: lead.country,
        phone: lead.phone,
        rating: lead.rating,
        reviewCount: lead.reviewCount,
        priceLevel: lead.priceLevel,
        openingHours: lead.hours,
        websiteStatus: lead.websiteStatus,
        verifiedNoWebsite: lead.verifiedNoWebsite,
        socials: lead.socials,
        source: lead.source,
        reviews: reviews.map((r) => ({ rating: r.rating, text: r.text.slice(0, 400), when: r.when })),
      },
      null,
      1,
    ),
  ].join("\n");

  const { object } = await generateObject({
    model: google(GEMINI_MODEL),
    schema: AnalysisSchema,
    prompt,
  });
  await spend("gemini");

  const score = Math.round(object.score);
  await d.insert(analyses).values({
    leadId,
    model: GEMINI_MODEL,
    score,
    reasoning: object.reasoning,
    businessProfile: object.businessProfile,
    sitePlan: object.sitePlan,
    outreach: object.outreach,
  });
  await d
    .update(leads)
    .set({ score, status: "analyzed" })
    .where(eq(leads.id, leadId));

  return { score };
}

/** Analyze the oldest un-analyzed lead. Returns remaining count. */
/** Narrow the batch to one country and/or one business type. */
export type BatchFilter = { country?: string | null; category?: string | null };

/**
 * Leads worth spending a Gemini call on: still new, not already known to have a
 * website, contactable (a lead with no phone shows up nowhere) and not already
 * contacted — optionally narrowed to one country and/or business type.
 *
 * The contacted exclusion is the same one the leads list uses, so the counts in
 * the ANALYZE selectors match what is actually in the list.
 */
function batchWhere(f: BatchFilter = {}) {
  const parts = [
    eq(leads.status, "new"),
    or(isNull(leads.verifiedNoWebsite), eq(leads.verifiedNoWebsite, true)),
    sql`${leads.phone} is not null and ${leads.phone} <> ''`,
    sql`not exists (select 1 from activities a where a.lead_id = ${leads.id})`,
  ];
  if (f.country) parts.push(eq(leads.country, f.country));
  if (f.category) parts.push(eq(leads.category, f.category));
  return and(...parts);
}

/** What the batch would work through, split by country and by business type. */
export async function batchQueue(f: BatchFilter = {}): Promise<{
  total: number;
  byCountry: { country: string; n: number }[];
  byCategory: { category: string; n: number }[];
}> {
  const d = db();
  const [{ n: total }] = await d
    .select({ n: sql<number>`count(*)::int` })
    .from(leads)
    .where(batchWhere(f));
  // The option lists ignore their own dimension, so picking a country still
  // shows every country, while the type list narrows to that country.
  const byCountry = await d
    .select({ country: sql<string>`coalesce(${leads.country}, '—')`, n: sql<number>`count(*)::int` })
    .from(leads)
    .where(batchWhere({ category: f.category }))
    .groupBy(sql`coalesce(${leads.country}, '—')`)
    .orderBy(sql`count(*) desc`);
  const byCategory = await d
    .select({ category: sql<string>`coalesce(${leads.category}, '—')`, n: sql<number>`count(*)::int` })
    .from(leads)
    .where(batchWhere({ country: f.country }))
    .groupBy(sql`coalesce(${leads.category}, '—')`)
    .orderBy(sql`count(*) desc`);
  return { total, byCountry, byCategory };
}

export async function analyzeNextNew(f: BatchFilter = {}): Promise<{
  analyzed: { id: number; name: string; score: number; dropped?: boolean; foundSite?: string } | null;
  remaining: number;
}> {
  const d = db();
  const wanted = batchWhere(f);
  const next = await d
    .select({ id: leads.id, name: leads.name })
    .from(leads)
    .where(wanted)
    .orderBy(sql`${leads.firstSeenAt} asc`)
    .limit(1);

  if (!next.length) return { analyzed: null, remaining: 0 };

  const out = await analyzeLead(next[0].id);
  const remainingRows = await d
    .select({ n: sql<number>`count(*)::int` })
    .from(leads)
    .where(wanted);

  return {
    analyzed: {
      id: next[0].id,
      name: next[0].name,
      score: out.score,
      dropped: out.dropped,
      foundSite: out.foundSite,
    },
    remaining: remainingRows[0]?.n ?? 0,
  };
}
