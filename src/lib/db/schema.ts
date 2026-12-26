import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export type SitePlan = {
  contentAngle: string;
  sellingPoints: string[];
  suggestedPages: string[];
};

export type Outreach = {
  localLanguageLabel: string;
  whatsappEn: string;
  whatsappLocal: string;
  callScript: string[];
  bestCallWindow: string;
};

export type SweepQuery = {
  source: "google" | "osm" | "tomtom" | "foursquare";
  categoryId: string;
  label: string;
};

export const leads = pgTable(
  "leads",
  {
    id: serial("id").primaryKey(),
    source: text("source").$type<"google" | "osm" | "tomtom" | "foursquare">().notNull(),
    sourceId: text("source_id").notNull(),
    name: text("name").notNull(),
    category: text("category"),
    types: jsonb("types").$type<string[]>(),
    address: text("address"),
    area: text("area"),
    city: text("city"),
    country: text("country"),
    lat: doublePrecision("lat"),
    lng: doublePrecision("lng"),
    phone: text("phone"),
    phoneIntl: text("phone_intl"),
    // a second number the source listed (international digits) — some shops
    // publish two lines and answer only one
    phoneAlt: text("phone_alt"),
    // only the Google Maps scraper finds one (from the business's own site) — rare for no-website leads
    email: text("email"),
    rating: doublePrecision("rating"),
    reviewCount: integer("review_count"),
    priceLevel: text("price_level"),
    hours: text("hours"),
    mapsUri: text("maps_uri"),
    websiteStatus: text("website_status")
      .$type<"none" | "social_only">()
      .notNull(),
    verifiedNoWebsite: boolean("verified_no_website"),
    verifiedAt: timestamp("verified_at"),
    socials: jsonb("socials").$type<string[]>(),
    languageHint: text("language_hint"),
    status: text("status").$type<"new" | "analyzed">().notNull().default("new"),
    score: integer("score"),
    isDemo: boolean("is_demo").notNull().default(false),
    firstSeenAt: timestamp("first_seen_at").notNull().defaultNow(),
    lastRefreshedAt: timestamp("last_refreshed_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("leads_source_uq").on(t.source, t.sourceId)],
);

export const analyses = pgTable("analyses", {
  id: serial("id").primaryKey(),
  leadId: integer("lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  model: text("model").notNull(),
  score: integer("score").notNull(),
  reasoning: text("reasoning").notNull(),
  businessProfile: text("business_profile").notNull(),
  sitePlan: jsonb("site_plan").$type<SitePlan>().notNull(),
  outreach: jsonb("outreach").$type<Outreach>().notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const searches = pgTable("searches", {
  id: serial("id").primaryKey(),
  label: text("label").notNull(),
  country: text("country"),
  city: text("city").notNull(),
  keyword: text("keyword"),
  categories: jsonb("categories").$type<string[]>().notNull(),
  sources: jsonb("sources").$type<string[]>().notNull(),
  queries: jsonb("queries").$type<SweepQuery[]>().notNull(),
  bbox: jsonb("bbox").$type<[number, number, number, number] | null>(), // s,w,n,e for OSM
  cursor: integer("cursor").notNull().default(0),
  // failed tries at the CURRENT cursor; reset when the cursor moves
  attempts: integer("attempts").notNull().default(0),
  // how far into the current query's results the last step got, so a query
  // too big for one step is carried on rather than started again
  itemOffset: integer("item_offset").notNull().default(0),
  requestsUsed: integer("requests_used").notNull().default(0),
  scanned: integer("scanned").notNull().default(0),
  leadsAdded: integer("leads_added").notNull().default(0),
  status: text("status")
    .$type<"running" | "stopped" | "complete">()
    .notNull()
    .default("running"),
  // why it stopped, or the last query it had to skip — shown on Discover
  lastError: text("last_error"),
  // newest leads first, capped — so a phone reopening Discover sees what it found
  feed: jsonb("feed").$type<{ name: string; src: string; meta: string; tag: string }[]>(),
  // the server drives the sweep; one driver at a time holds this lease
  leaseUntil: timestamp("lease_until"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// Google Maps scans queued from Discover and run by the GitHub Actions worker
// (.github/workflows/gmaps.yml → scripts/gmaps.mjs --worker).
export const gmapsJobs = pgTable("gmaps_jobs", {
  id: serial("id").primaryKey(),
  city: text("city").notNull(),
  country: text("country").notNull(),
  categories: jsonb("categories").$type<string[]>().notNull(),
  status: text("status").$type<"queued" | "running" | "complete" | "stopped" | "error">().notNull().default("queued"),
  done: integer("done").notNull().default(0),
  listings: integer("listings").notNull().default(0),
  added: integer("added").notNull().default(0),
  withEmail: integer("with_email").notNull().default(0),
  /** failed tries so far — a failure is retried on a fresh GitHub machine up to GMAPS_MAX_TRIES */
  attempts: integer("attempts").notNull().default(0),
  error: text("error"),
  runUrl: text("run_url"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  startedAt: timestamp("started_at"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const activities = pgTable("activities", {
  id: serial("id").primaryKey(),
  leadId: integer("lead_id")
    .notNull()
    .references(() => leads.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // NOTE | CALL | WHATSAPP | VISIT | SYSTEM (follow-ups: any kind + dueAt)
  note: text("note").notNull(),
  dueAt: timestamp("due_at"),
  done: boolean("done").notNull().default(false),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const quotaUsage = pgTable(
  "quota_usage",
  {
    id: serial("id").primaryKey(),
    provider: text("provider").notNull(),
    period: text("period").notNull(), // '2026-07' (month) or '2026-07-19' (day)
    count: integer("count").notNull().default(0),
  },
  (t) => [uniqueIndex("quota_provider_period_uq").on(t.provider, t.period)],
);

export const contactedArchive = pgTable("contacted_archive", {
  id: serial("id").primaryKey(),
  leadName: text("lead_name").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  archivedAt: timestamp("archived_at").notNull().defaultNow(),
});

// Businesses that must never come back: already contacted, or deleted on
// purpose. Sweeping the same city finds the same places every time, so without
// this a deleted lead reappears on the next sweep and a contacted one gets
// pitched twice. Keyed by the source's own id, with enough of a snapshot to
// still know who was contacted after the lead row is gone.
export const skipped = pgTable(
  "skipped",
  {
    id: serial("id").primaryKey(),
    source: text("source").notNull(),
    sourceId: text("source_id").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),
    country: text("country"),
    category: text("category"),
    reason: text("reason").$type<"contacted" | "deleted" | "has_website" | "closed">().notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("skipped_source_uq").on(t.source, t.sourceId)],
);

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});
