// Google Maps rows from the PC scraper (google-maps-scraper-kit, run by
// scripts/gmaps.mjs) → NormalizedLead. The kit runs on Sumit's PC, logged out of
// Google; Alex only receives its JSON. Everything here is untrusted input.
import { z } from "zod";
import { DIRECTORY_HOSTS, SOCIAL_HOSTS } from "@/lib/config";
import { classifyWebsite, digitsPhone, isLiveWebsite, NormalizedLead } from "./types";

const str = z.string().max(4000).optional().catch(undefined);

/** The kit's --full --json columns Alex uses; the rest is dropped. */
export const ScraperRow = z.object({
  place_id: str,
  cid: str,
  data_id: str,
  title: str,
  category: str,
  categories: str,
  address: str,
  complete_address: str,
  latitude: str,
  longitude: str,
  phone: str,
  website: str,
  emails: str,
  review_rating: str,
  review_count: str,
  price_range: str,
  link: str,
  instagram: str,
  facebook: str,
});
export type ScraperRow = z.infer<typeof ScraperRow>;

const num = (s: string | undefined) => {
  const n = s ? Number(s) : NaN;
  return Number.isFinite(n) ? n : null;
};

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[a-z]{2,}$/i;

function firstEmail(raw: string | undefined): string | null {
  const e = (raw ?? "").split(/[\s,;]+/).find((x) => EMAIL_RE.test(x));
  return e ? e.toLowerCase() : null;
}

function borough(json: string | undefined): string | null {
  try {
    const v = JSON.parse(json ?? "");
    return typeof v?.borough === "string" && v.borough ? v.borough : null;
  } catch {
    return null;
  }
}

function fromScraperRow(r: ScraperRow): NormalizedLead | null {
  const sourceId = r.place_id || r.cid || r.data_id;
  const name = r.title?.trim();
  if (!sourceId || !name) return null;

  const ws = classifyWebsite(r.website || null, SOCIAL_HOSTS, DIRECTORY_HOSTS);
  // the kit's own instagram/facebook columns are the clean URLs; the website
  // slot often repeats one with ?igshid=… tracking on it
  const key = (u: string) => u.split("?")[0].replace(/\/+$/, "").replace("://www.", "://").toLowerCase();
  const socials = [r.instagram, r.facebook, ws.social].filter(
    (u, i, a): u is string =>
      !!u && /^https?:\/\//.test(u) && a.findIndex((v) => v && key(v) === key(u)) === i,
  );
  return {
    source: "google",
    sourceId,
    name,
    category: r.category || null,
    types: (r.categories ?? "").split(/[|,]/).map((s) => s.trim()).filter(Boolean),
    // the kit prefixes the business name: "Lupita makeup, Av. … 1581, …"
    address: r.address ? r.address.replace(new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")},\\s*`), "") : null,
    area: borough(r.complete_address),
    lat: num(r.latitude),
    lng: num(r.longitude),
    phone: r.phone || null,
    phoneIntl: digitsPhone(r.phone),
    phoneAlt: null,
    rating: num(r.review_rating),
    reviewCount: num(r.review_count),
    priceLevel: r.price_range || null,
    hours: null,
    mapsUri: r.link && /^https:\/\/www\.google\.com\/maps\//.test(r.link) ? r.link : null,
    websiteStatus: ws.status,
    socials,
    email: firstEmail(r.emails),
  };
}

/**
 * Normalize one row. A listed website only disqualifies the lead if it actually
 * loads — Maps is full of dead domains, and those businesses still need a site.
 */
export async function normalizeScraperRow(r: ScraperRow): Promise<NormalizedLead | null> {
  const c = fromScraperRow(r);
  if (c?.websiteStatus === "has_site" && !(await isLiveWebsite(r.website!))) {
    return { ...c, websiteStatus: "none" };
  }
  return c;
}
