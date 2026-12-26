// Google Maps leads, scraped on this PC and sent to Alex.
//
//   npm run gmaps -- "makeup artist" "Guadalajara, Mexico"
//   npm run gmaps -- "gym" "Austin, United States" --grid 3     # bigger city: 3x3 tiles
//   npm run gmaps -- "bakery" "Lyon, France" --local            # into `npm run dev` instead
//
// Use Alex's own business-type names ("makeup artist", "salon", "gym"…) so the
// leads land under that type in the leads filter; any other words still work.
//
// Runs google-maps-scraper-kit (AGPL, kept in its own folder — never copied into
// this repo) logged out of Google, then posts the rows to /api/leads/import,
// which keeps only businesses with no live website and dedupes as sweeps do.
// Needs in .env: ALEX_PASSWORD. Optional: ALEX_URL, GMAPS_KIT_DIR, PYTHON.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BATCH = 25;
const PROD_URL = "https://alex-ai-xorvion.vercel.app";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const localAt = args.indexOf("--local");
const local = localAt >= 0;
if (local) args.splice(localAt, 1);
const grid = flag("--grid");
// each depth step loads ~20 more places: 5 ≈ 100 places in under a minute
const depth = flag("--depth") ?? "5";
const [keyword, place] = args;
const comma = place?.lastIndexOf(",") ?? -1;
if (!keyword || comma < 1) {
  console.error('usage: npm run gmaps -- "<business type>" "<City, Country>" [--grid 2-10] [--depth N] [--local]');
  process.exit(1);
}
const city = place.slice(0, comma).trim();
const country = place.slice(comma + 1).trim();

const base = (local ? "http://localhost:3000" : process.env.ALEX_URL || PROD_URL).replace(/\/$/, "");
const kit = resolve(process.env.GMAPS_KIT_DIR || "../google-maps-scraper-kit");
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
if (!process.env.ALEX_PASSWORD) {
  console.error("✗ ALEX_PASSWORD is not set in .env");
  process.exit(1);
}

async function post(path, body, cookie) {
  const send = () =>
    fetch(base + path, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
  // a keep-alive socket left idle through a long scrape gets closed under us — one retry on a fresh one
  const res = await send().catch(send);
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path} → ${res.status} ${json.error ?? ""}`);
  return { json, res };
}

function run(script, extra) {
  const r = spawnSync(python, [join(kit, "scripts", script), ...extra], { stdio: "inherit", cwd: kit });
  if (r.error || r.status !== 0) {
    throw new Error(`${script} failed${r.error ? `: ${r.error.message}` : ` (exit ${r.status})`} — is the kit at ${kit}?`);
  }
}

// 1. log in and check the country before a scrape that can take minutes
const { res } = await post("/api/auth/login", { password: process.env.ALEX_PASSWORD });
const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const { json: pre } = await post("/api/leads/import", { city, country, rows: [] }, cookie);
console.log(`▶ Alex at ${base} · ${city}, ${pre.country} (${pre.iso})`);

// 2. scrape — all listings, websites included: Alex decides which sites are real
run("engine.py", ["start"]);
const dir = mkdtempSync(join(tmpdir(), "alex-gmaps-"));
const out = join(dir, "rows.json");
try {
  run("scrape.py", [
    keyword,
    "--city", `${city}, ${pre.country}`,
    "--country", pre.iso.toLowerCase(),
    "--depth", depth,
    ...(grid ? ["--grid", grid] : []),
    "--full", "--json", "--out", out,
    "--max-time", "900",
  ]);
  const rows = JSON.parse(readFileSync(out, "utf8"));

  // 3. send to Alex in batches
  const total = { added: 0, updated: 0, skipped: 0, withEmail: 0 };
  for (let i = 0; i < rows.length; i += BATCH) {
    const { json } = await post("/api/leads/import", { city, country, category: keyword, rows: rows.slice(i, i + BATCH) }, cookie);
    for (const k of Object.keys(total)) total[k] += json[k];
    process.stdout.write(`\r▶ Importing ${Math.min(i + BATCH, rows.length)}/${rows.length}…`);
  }
  console.log(
    `\n✓ ${rows.length} listings → ${total.added} new leads (${total.withEmail} with email), ` +
      `${total.updated} refreshed, ${total.skipped} skipped (live website, duplicate or contacted)`,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}
