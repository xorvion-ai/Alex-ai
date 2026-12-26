// Discovery engine — one "step" processes one query unit (client-driven chunks).

import { and, between, eq, sql } from "drizzle-orm";
import { countryName, LANGUAGE_HINTS, toInternational } from "@/lib/config";
import { getCategory } from "@/lib/categories";
import { db, leads, searches, SweepQuery } from "@/lib/db";
import { similarName } from "@/lib/dedupe";
import { geocodeCity, normalizeOsmElement, overpassSearch } from "@/lib/leadsource/osm";
import { SRC_TAG } from "@/lib/client";
import { foursquareSearch, normalizeFoursquarePlace } from "@/lib/leadsource/foursquare";
import { normalizeTomtomPoi, tomtomPoiSearch } from "@/lib/leadsource/tomtom";
import { NormalizedLead } from "@/lib/leadsource/types";
import { QuotaExceededError } from "@/lib/quota";
import { isSkipped, phoneKey } from "@/lib/skip";

/** How long one step works through candidates before handing back. */
const STEP_BUDGET_MS = 60_000;
/** How many times a failing query is retried before the sweep moves on. */
const MAX_ATTEMPTS = 3;
const FEED_KEEP = 60;
// One server invocation steps a sweep for this long, then hands over to a fresh
// one. maxDuration is 300 s and a single slow step (Overpass mirrors + the 60 s
// candidate budget) can take ~200 s, so leave that much headroom.
const DRIVE_BUDGET_MS = 100_000;
const STEP_RETRY_MS = [5_000, 15_000, 30_000];
const LEASE_MS = 5 * 60_000;

export type FeedItem = {
  name: string;
  src: "G" | "OSM" | "TT" | "FSQ";
  meta: string;
  tag: "NO_SITE" | "SOCIAL";
};

export type SweepProgress = {
  searchId: number;
  status: "running" | "stopped" | "complete";
  cursor: number;
  total: number;
  requests: number;
  scanned: number;
  added: number;
  quotaBlocked?: boolean;
  error?: string;
  /** this step ran out of time and the next one continues the same query */
  partial?: boolean;
};

export async function createSweep(input: {
  country: string;
  city: string;
  keyword?: string;
  categories: string[];
  sources: ("osm" | "tomtom" | "foursquare")[];
}): Promise<{ id: number; total: number; estRequests: number; warning?: string }> {
  const city = input.city.trim();
  if (!city) throw new Error("City / area is required");
  if (!input.categories.length) throw new Error("Pick at least one business type");
  if (!input.sources.length) throw new Error("Pick at least one lead source");

  const cname = countryName(input.country);

  await stopStaleSweeps();

  // OSM and TomTom both need a bounding box (from free Nominatim geocoding)
  let bbox: [number, number, number, number] | null = null;
  // Google Maps is no longer swept here (it comes in through the PC scraper
  // import), so an old client asking for it just gets the free sources.
  const sources = input.sources.filter((s) => s === "osm" || s === "tomtom" || s === "foursquare");
  if (!sources.length) throw new Error("Pick at least one lead source");
  bbox = await geocodeCity(city, cname || null);
  if (!bbox) throw new Error("couldn't locate this city on the map");

  const queries: SweepQuery[] = [];
  for (const source of sources) {
    for (const categoryId of input.categories) {
      const cat = getCategory(categoryId);
      queries.push({
        source,
        categoryId,
        label: `${cat.label} · ${city}${source === "osm" ? " (OSM)" : source === "tomtom" ? " (TomTom)" : " (Foursquare)"}`,
      });
    }
  }

  const label = `${input.categories.join("+")} · ${city}`;
  const rows = await db()
    .insert(searches)
    .values({
      label,
      country: cname || null,
      city,
      keyword: input.keyword?.trim() || null,
      categories: input.categories,
      sources,
      queries,
      bbox,
    })
    .returning({ id: searches.id });

  const tomtomQueries = queries.filter((q) => q.source === "tomtom" || q.source === "foursquare").length;
  return {
    id: rows[0].id,
    total: queries.length,
    estRequests: tomtomQueries,
  };
}

/** The candidate's columns, as stored. */
function fields(c: NormalizedLead, country: string | null) {
  return {
    name: c.name,
    category: c.category,
    types: c.types,
    address: c.address,
    area: c.area,
    lat: c.lat,
    lng: c.lng,
    phone: c.phone,
    // stored in full international form — wa.me and Places both need it
    phoneIntl: toInternational(c.phoneIntl ?? c.phone, country),
    phoneAlt: toInternational(c.phoneAlt, country),
    rating: c.rating,
    reviewCount: c.reviewCount,
    priceLevel: c.priceLevel,
    hours: c.hours,
    mapsUri: c.mapsUri,
    websiteStatus: c.websiteStatus as "none" | "social_only",
    socials: c.socials,
    // a source without emails must not wipe one the scraper found
    ...(c.email ? { email: c.email } : {}),
  };
}

/** Upsert one candidate. Returns whether it was newly added. */
export async function insertLead(
  cand: NormalizedLead,
  ctx: { city: string; country: string | null },
): Promise<"added" | "updated" | "skipped"> {
  if (cand.websiteStatus === "has_site" || !cand.name) return "skipped";
  // Already contacted or deleted once — never bring it back.
  if (await isSkipped(cand.source, cand.sourceId, cand.phoneIntl ?? cand.phone)) return "skipped";

  const d = db();
  const existing = await d
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.source, cand.source), eq(leads.sourceId, cand.sourceId)));

  if (existing.length) {
    await d
      .update(leads)
      .set({ ...fields(cand, ctx.country), lastRefreshedAt: new Date() })
      .where(eq(leads.id, existing[0].id));
    return "updated";
  }

  // Cross-source dedup, first pass: the same phone number is the same business,
  // whatever the sources call it. Names differ between Google, TomTom and OSM
  // ("Rose Clothing" vs "Rose Clothing Inc"), so name+distance alone let the
  // same shop into the list twice.
  const key = phoneKey(cand.phoneIntl ?? cand.phone);
  if (key) {
    const samePhone = await d
      .select({ id: leads.id })
      .from(leads)
      .where(
        sql`right(regexp_replace(coalesce(${leads.phoneIntl}, ${leads.phone}, ''), '[^0-9]', '', 'g'), 9) = ${key}`,
      )
      .limit(1);
    if (samePhone.length) return "skipped";
  }

  // Cross-source dedup, second pass: same-ish name within ~150 m from the other source.
  if (cand.lat != null && cand.lng != null) {
    const nearby = await d
      .select({ id: leads.id, name: leads.name, source: leads.source })
      .from(leads)
      .where(
        and(
          between(leads.lat, cand.lat - 0.0015, cand.lat + 0.0015),
          between(leads.lng, cand.lng - 0.0015, cand.lng + 0.0015),
        ),
      );
    if (nearby.some((n) => n.source !== cand.source && similarName(n.name, cand.name))) {
      return "skipped";
    }
  }

  // The existence check above happened a few queries ago — long enough for a
  // second run of the same query (a retry, or another tab stepping the same
  // sweep) to insert this row in between. Losing
  // that race is normal and must not abort the whole query, so the conflict is
  // absorbed and reported as "already had it".
  const inserted = await d
    .insert(leads)
    .values({
      source: cand.source,
      sourceId: cand.sourceId,
      ...fields(cand, ctx.country),
      city: ctx.city,
      country: ctx.country,
      languageHint: ctx.country ? (LANGUAGE_HINTS[ctx.country] ?? null) : null,
    })
    .onConflictDoNothing({ target: [leads.source, leads.sourceId] })
    .returning({ id: leads.id });
  return inserted.length ? "added" : "skipped";
}

export async function stepSweep(
  searchId: number,
): Promise<{ progress: SweepProgress; newLeads: FeedItem[] }> {
  const d = db();
  const rows = await d.select().from(searches).where(eq(searches.id, searchId));
  const s = rows[0];
  if (!s) throw new Error("Sweep not found");

  const toProgress = (over: Partial<SweepProgress> = {}): SweepProgress => ({
    searchId: s.id,
    status: s.status,
    cursor: s.cursor,
    total: s.queries.length,
    requests: s.requestsUsed,
    scanned: s.scanned,
    added: s.leadsAdded,
    ...over,
  });

  if (s.status !== "running" || s.cursor >= s.queries.length) {
    if (s.status === "running") {
      await d.update(searches).set({ status: "complete", updatedAt: new Date() }).where(eq(searches.id, s.id));
      return { progress: toProgress({ status: "complete" }), newLeads: [] };
    }
    return { progress: toProgress(), newLeads: [] };
  }

  const q = s.queries[s.cursor];
  const cat = getCategory(q.categoryId);
  const ctx = { city: s.city, country: s.country };
  const feed: FeedItem[] = [];
  let requests = 0;
  let scanned = 0;
  let added = 0;
  let quotaBlocked = false;
  let error: string | undefined;

  // OSM and TomTom queries can return hundreds of shops, and every NEW one
  // costs a Maps lookup and a website check, so one query used to run for
  // minutes until the platform killed the step. The cursor never moved, the
  // page gave up, and the sweep had to be started again from zero.
  //
  // Now such a query works for at most STEP_BUDGET_MS, records exactly which
  // result it reached (itemOffset), and the next step carries on from there —
  // every step moves forward, so it cannot loop.
  const startAt = s.itemOffset;
  let nextOffset = 0;
  let partial = false;
  let deadline = Infinity;
  const startClock = () => {
    deadline = Date.now() + STEP_BUDGET_MS;
  };
  /** Stop before result `i` if time is up — but always do at least one. */
  const outOfTime = (i: number) => {
    if (i === startAt || Date.now() < deadline) return false;
    partial = true;
    nextOffset = i;
    return true;
  };

  const pushFeed = (lead: NormalizedLead) => {
    feed.push({
      name: lead.name,
      src: SRC_TAG[lead.source],
      meta: `${lead.category ?? lead.types[0] ?? "business"} · ${lead.area ?? s.city}`,
      tag: lead.websiteStatus === "social_only" ? "SOCIAL" : "NO_SITE",
    });
  };

  try {
    if (q.source === "tomtom" || q.source === "foursquare") {
      if (!s.bbox) throw new Error("Missing map bounding box");
      const queryText =
        q.categoryId === "any"
          ? s.keyword || "shop"
          : `${cat.label}${s.keyword ? ` ${s.keyword}` : ""}`;
      const fsq = q.source === "foursquare";
      let results: unknown[];
      if (fsq) {
        // Foursquare matches every word strictly: "makeup artist" finds 0 where
        // "makeup" finds 50. Use the short id, and on nothing retry its first word.
        const fsqText = q.categoryId === "any" ? queryText : `${q.categoryId}${s.keyword ? ` ${s.keyword}` : ""}`;
        results = await foursquareSearch(fsqText, s.bbox);
        if (!results.length && fsqText.includes(" ")) {
          requests++;
          results = await foursquareSearch(fsqText.split(" ")[0], s.bbox);
        }
      } else {
        results = await tomtomPoiSearch(queryText, s.bbox);
      }
      requests++;
      startClock();
      for (let i = startAt; i < results.length; i++) {
        if (outOfTime(i)) break;
        const r = results[i];
        const cand = fsq ? normalizeFoursquarePlace(r, q.categoryId) : normalizeTomtomPoi(r, q.categoryId);
        if (!cand) continue;
        scanned++;
        // no phone and no Instagram/Facebook = no way to reach them (about half
        // of Foursquare's places, a fifth of TomTom's)
        if (!cand.phone && !cand.socials.length) continue;
        const outcome = await insertLead(cand, ctx);
        if (outcome === "added") {
          added++;
          pushFeed(cand);
        }
      }
    } else {
      if (!s.bbox) throw new Error("Missing map bounding box");
      const elements = await overpassSearch(cat, s.bbox);
      startClock();
      for (let i = startAt; i < elements.length; i++) {
        if (outOfTime(i)) break;
        const el = elements[i];
        const cand = normalizeOsmElement(el, q.categoryId);
        if (!cand) continue;
        scanned++;
        // OSM entries usually list no contact at all. Keep only reachable ones:
        // require a phone (the only channel we can act on — no email pipeline).
        if (!cand.phone) continue;
        if (s.keyword) {
          const hay = `${cand.name} ${cand.types.join(" ")}`.toLowerCase();
          if (!hay.includes(s.keyword.toLowerCase())) continue;
        }
        const outcome = await insertLead(cand, ctx);
        if (outcome === "added") {
          added++;
          pushFeed(cand);
        }
      }
    }
  } catch (e) {
    if (e instanceof QuotaExceededError) {
      quotaBlocked = true;
      error = `Quota Guardian stopped the sweep — ${e.message}`;
    } else {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  // Where the cursor goes next:
  //  - out of time  → stay, the next step continues this query
  //  - a failure (a busy Overpass mirror, a timeout) → stay and RETRY, up to
  //    MAX_ATTEMPTS. It used to move straight on, which is how a sweep quietly
  //    lost whole queries ("all Overpass servers busy" and the next one ran).
  //  - after MAX_ATTEMPTS failures → move on, and say the query was skipped.
  const failed = !!error && !quotaBlocked;
  const attempts = failed ? s.attempts + 1 : 0;
  const giveUp = failed && attempts >= MAX_ATTEMPTS;
  const advance = !quotaBlocked && !partial && (!failed || giveUp);
  const cursor = advance ? s.cursor + 1 : s.cursor;
  const status: "running" | "stopped" | "complete" = quotaBlocked
    ? "stopped"
    : cursor >= s.queries.length
      ? "complete"
      : "running";
  if (failed) {
    error = giveUp
      ? `${q.source}/${q.categoryId} skipped after ${MAX_ATTEMPTS} tries — ${error}`
      : `${error} — retrying (${attempts}/${MAX_ATTEMPTS})`;
  }

  await d
    .update(searches)
    .set({
      cursor,
      attempts: advance ? 0 : attempts,
      // where the next step picks this query back up: the result reached, or
      // the top of the next query. A failed step keeps the last good offset.
      itemOffset: advance ? 0 : partial ? nextOffset : s.itemOffset,
      requestsUsed: s.requestsUsed + requests,
      // each pass scans only results the last one didn't reach, so this adds up
      scanned: s.scanned + scanned,
      leadsAdded: s.leadsAdded + added,
      // Only a step that ENDS the sweep writes its status. Writing "running"
      // back would undo a STOP pressed while this step was working.
      ...(status !== "running" ? { status } : {}),
      lastError: error ?? s.lastError,
      feed: feed.length ? [...feed.slice().reverse(), ...(s.feed ?? [])].slice(0, FEED_KEEP) : s.feed,
      updatedAt: new Date(),
    })
    .where(eq(searches.id, s.id));

  return {
    progress: {
      searchId: s.id,
      status,
      cursor,
      total: s.queries.length,
      requests: s.requestsUsed + requests,
      scanned: s.scanned + scanned,
      added: s.leadsAdded + added,
      quotaBlocked,
      error,
      partial,
    },
    newLeads: feed,
  };
}

export async function resumeSweep(searchId: number): Promise<void> {
  await db()
    .update(searches)
    .set({ status: "running", attempts: 0, updatedAt: new Date() })
    .where(
      and(
        eq(searches.id, searchId),
        eq(searches.status, "stopped"),
        sql`${searches.cursor} < jsonb_array_length(${searches.queries}::jsonb)`,
      ),
    );
}

export async function stopSweep(searchId: number): Promise<void> {
  await db()
    .update(searches)
    .set({ status: "stopped", updatedAt: new Date() })
    .where(and(eq(searches.id, searchId), eq(searches.status, "running")));
}

export async function recentSweeps(limit = 5) {
  return db()
    .select()
    .from(searches)
    .orderBy(sql`${searches.createdAt} desc`)
    .limit(limit);
}

/**
 * Claim the right to drive this sweep. Only one server invocation steps a
 * sweep at a time; a driver that died lets its lease run out, and the next
 * status poll (or RESUME) starts a new one.
 */
export async function claimSweepLease(searchId: number): Promise<boolean> {
  const rows = await db()
    .update(searches)
    .set({ leaseUntil: sql`now() + ${sql.raw(`interval '${LEASE_MS / 1000} seconds'`)}` })
    .where(
      and(
        eq(searches.id, searchId),
        eq(searches.status, "running"),
        sql`(${searches.leaseUntil} is null or ${searches.leaseUntil} < now())`,
      ),
    )
    .returning({ id: searches.id });
  return rows.length > 0;
}

/**
 * Step a sweep on the server until it finishes, stops, or this invocation's
 * time budget runs out. Returns true when it is still running and needs a
 * fresh invocation to carry on. Runs with nobody watching — the phone can be
 * closed. An unexpected failure stops the sweep and records why.
 */
export async function driveSweep(searchId: number): Promise<boolean> {
  const until = Date.now() + DRIVE_BUDGET_MS;
  let fails = 0;
  try {
    for (;;) {
      let progress: SweepProgress;
      try {
        progress = (await stepSweep(searchId)).progress;
        fails = 0;
      } catch (e) {
        // a database blip or a timeout: wait and retry, as the page used to
        if (fails >= STEP_RETRY_MS.length) throw e;
        await new Promise((r) => setTimeout(r, STEP_RETRY_MS[fails++]));
        continue;
      }
      if (progress.status !== "running") return false;
      if (Date.now() > until) return true;
      if (!progress.partial) await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    await db()
      .update(searches)
      .set({ status: "stopped", lastError: `stopped: ${e instanceof Error ? e.message : String(e)}`, updatedAt: new Date() })
      .where(eq(searches.id, searchId));
    return false;
  } finally {
    // hand the lease back so the next invocation can claim it at once
    await db().update(searches).set({ leaseUntil: null }).where(eq(searches.id, searchId)).catch(() => {});
  }
}

/**
 * The server drives sweeps now, so one that has not moved for 15 minutes has
 * lost its driver (a crashed invocation, a deploy mid-run). Say so instead of
 * showing it "running" forever.
 */
export async function stopStaleSweeps(): Promise<void> {
  await db()
    .update(searches)
    .set({ status: "stopped", lastError: "stopped: the server stopped working on it for 15 minutes — press RESUME" })
    .where(and(eq(searches.status, "running"), sql`${searches.updatedAt} < now() - interval '15 minutes'`));
}
