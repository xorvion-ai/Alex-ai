// Foursquare Places — fourth lead source. Card-free, but the free tier is small
// (reported as 500 calls/month since June 2026), so: one request per category,
// and only "Pro" fields — rating/hours/photos are Premium and bill from call one.

import { DIRECTORY_HOSTS, SOCIAL_HOSTS } from "@/lib/config";
import { guard, spend } from "@/lib/quota";
import { BBox } from "./osm";
import { classifyWebsite, cleanCategory, digitsPhone, NormalizedLead } from "./types";

// Pro fields only. Naming a Premium field here would make every call billable.
const FIELDS = "fsq_place_id,name,latitude,longitude,location,categories,tel,website,social_media";

function apiKey(): string {
  const k = process.env.FOURSQUARE_API_KEY;
  if (!k) throw new Error("FOURSQUARE_API_KEY is not set — see .env.example");
  return k;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type FsqPlace = any;

export async function foursquareSearch(queryText: string, bbox: BBox): Promise<FsqPlace[]> {
  await guard("foursquare");
  const [s, w, n, e] = bbox;
  const lat = (s + n) / 2;
  const lon = (w + e) / 2;
  const dLat = ((n - s) / 2) * 111_000;
  const dLon = ((e - w) / 2) * 111_000 * Math.cos((lat * Math.PI) / 180);
  const radius = Math.min(30_000, Math.max(3_000, Math.round(Math.hypot(dLat, dLon))));

  const url =
    `https://places-api.foursquare.com/places/search?query=${encodeURIComponent(queryText)}` +
    `&ll=${lat.toFixed(5)},${lon.toFixed(5)}&radius=${radius}&limit=50&fields=${FIELDS}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${apiKey()}`,
      "X-Places-Api-Version": "2025-06-17",
      accept: "application/json",
    },
    signal: AbortSignal.timeout(20_000),
  });
  await spend("foursquare");
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Foursquare search failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  return json.results ?? [];
}

export function normalizeFoursquarePlace(r: FsqPlace, categoryId: string | null): NormalizedLead | null {
  const name: string | undefined = r.name;
  if (!name || !r.fsq_place_id) return null;

  let url: string | null = r.website ?? null;
  if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
  const ws = classifyWebsite(url, SOCIAL_HOSTS, DIRECTORY_HOSTS);

  const sm = r.social_media ?? {};
  const socials = [
    ws.social,
    sm.instagram ? `https://www.instagram.com/${String(sm.instagram).replace(/^@/, "")}` : null,
    sm.facebook_id ? `https://www.facebook.com/${sm.facebook_id}` : null,
  ].filter((u): u is string => !!u);

  const phone: string | null = r.tel ?? null;
  const lat: number | null = r.latitude ?? null;
  const lng: number | null = r.longitude ?? null;
  const cats: string[] = (r.categories ?? []).map((c: { name?: string }) => c.name).filter(Boolean);
  const loc = r.location ?? {};
  // Instagram / Facebook in social_media is still a social-only presence
  const status = ws.status === "none" && socials.length ? "social_only" : ws.status;

  return {
    source: "foursquare",
    sourceId: String(r.fsq_place_id),
    name,
    category: cleanCategory(categoryId) ?? cats[0] ?? null,
    types: cats.slice(0, 5),
    address: loc.formatted_address ?? loc.address ?? null,
    area: (Array.isArray(loc.neighborhood) ? loc.neighborhood[0] : loc.neighborhood) ?? loc.locality ?? null,
    lat,
    lng,
    phone,
    phoneIntl: digitsPhone(phone),
    phoneAlt: null,
    rating: null,
    reviewCount: null,
    priceLevel: null,
    hours: null,
    mapsUri: lat != null && lng != null ? `https://www.google.com/maps/search/?api=1&query=${lat},${lng}` : null,
    websiteStatus: status,
    socials,
  };
}
