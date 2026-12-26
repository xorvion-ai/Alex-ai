// Google Maps leads, scraped with google-maps-scraper-kit and sent to Alex.
//
// On the PC:
//   npm run gmaps -- "makeup artist" "Guadalajara, Mexico"
//   npm run gmaps -- "gym" "Austin, United States" --grid 3     # bigger city: 3x3 tiles
//   npm run gmaps -- "bakery" "Lyon, France" --local            # into `npm run dev` instead
//
// As the online worker (GitHub Actions, .github/workflows/gmaps.yml):
//   node scripts/gmaps.mjs --worker      # runs every scan queued from Discover, then exits
//
// Use Alex's own business-type names ("makeup artist", "salon", "gym"…) so the
// leads land under that type in the leads filter; any other words still work.
//
// The kit (AGPL, kept in its own folder — never copied into this repo) runs
// logged out of Google in a throwaway Chrome profile. Rows go to
// /api/leads/import, which keeps only reachable businesses with no live website
// and skips anything already scanned, contacted or deleted.
// Needs ALEX_PASSWORD (.env, or a GitHub secret). Optional: ALEX_URL, GMAPS_KIT_DIR, PYTHON.
import { spawn } from "node:child_process";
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
const take = (name) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const local = take("--local");
const worker = take("--worker");
const peek = take("--peek");
const grid = flag("--grid");
// each depth step loads ~20 more places: 5 ≈ 100 places in under a minute
const depth = flag("--depth") ?? "5";

const base = (local ? "http://localhost:3000" : process.env.ALEX_URL || PROD_URL).replace(/\/$/, "");
const kit = resolve(process.env.GMAPS_KIT_DIR || "../google-maps-scraper-kit");
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
if (!process.env.ALEX_PASSWORD) {
  console.error("✗ ALEX_PASSWORD is not set");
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
  if (!res.ok) throw new Error(`${path} → ${res.status} ${json.error ?? ""}`.trim());
  return { json, res };
}

/** Run a kit script, streaming its output; on failure throw with the kit's own reason. */
function run(script, extra) {
  return new Promise((done, fail) => {
    const child = spawn(python, [join(kit, "scripts", script), ...extra], {
      cwd: kit,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    let tail = "";
    const keep = (chunk, to) => {
      to.write(chunk);
      tail = (tail + chunk.toString("utf8")).slice(-4000);
    };
    child.stdout.on("data", (c) => keep(c, process.stdout));
    child.stderr.on("data", (c) => keep(c, process.stderr));
    child.on("error", (e) => fail(new Error(`${script}: ${e.message} — is Python installed and the kit at ${kit}?`)));
    child.on("close", (code) => {
      if (code === 0) return done();
      const lines = tail.split(/\r?\n|\r/).map((l) => l.trim()).filter(Boolean).reverse();
      const why = lines.find((l) => l.startsWith("✗")) ?? lines[0] ?? `exit ${code}`;
      fail(new Error(`${script}: ${why.replace(/^✗\s*/, "")}`.slice(0, 400)));
    });
  });
}

async function login() {
  const { res } = await post("/api/auth/login", { password: process.env.ALEX_PASSWORD });
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

/** Scrape one business type in one city and import it. Returns the totals. */
async function scrapeOne(cookie, keyword, city, country) {
  // checks the login and country before a scrape that can take minutes
  const { json: pre } = await post("/api/leads/import", { city, country, rows: [] }, cookie);
  console.log(`▶ ${keyword} · ${city}, ${pre.country} (${pre.iso}) → ${base}`);
  const dir = mkdtempSync(join(tmpdir(), "alex-gmaps-"));
  const out = join(dir, "rows.json");
  try {
    // all listings, websites included: Alex decides which sites are real
    await run("scrape.py", [
      keyword,
      "--city", `${city}, ${pre.country}`,
      "--country", pre.iso.toLowerCase(),
      "--depth", depth,
      ...(grid ? ["--grid", grid] : []),
      "--full", "--json", "--out", out,
      "--max-time", "900",
    ]);
    const rows = JSON.parse(readFileSync(out, "utf8"));
    // Maps always shows something for "<type> in <city>" — nothing at all means a captcha / block
    if (!rows.length) throw new Error("Google Maps returned 0 places — probably blocked (captcha)");
    const total = { listings: rows.length, added: 0, updated: 0, skipped: 0, withEmail: 0 };
    for (let i = 0; i < rows.length; i += BATCH) {
      const { json } = await post("/api/leads/import", { city, country, category: keyword, rows: rows.slice(i, i + BATCH) }, cookie);
      for (const k of ["added", "updated", "skipped", "withEmail"]) total[k] += json[k];
    }
    console.log(
      `✓ ${rows.length} listings → ${total.added} new leads (${total.withEmail} with email), ` +
        `${total.updated} refreshed, ${total.skipped} skipped (no contact, live website, duplicate or contacted)`,
    );
    return total;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run every queued scan, one at a time, reporting progress and stopping on STOP. */
async function runWorker(cookie) {
  const runUrl = process.env.GITHUB_RUN_URL || null;
  for (;;) {
    const { json } = await post("/api/gmaps/claim", { runUrl }, cookie);
    const job = json.job;
    if (!job) return console.log("▶ no queued google maps scans");
    console.log(`▶ job #${job.id}: ${job.categories.join(", ")} · ${job.city}, ${job.country}`);
    // a retried scan picks up at the first type that did not finish
    const t = { done: job.done, listings: job.listings, added: job.added, withEmail: job.withEmail };
    const report = (extra = {}) => post(`/api/gmaps/${job.id}/progress`, { ...t, ...extra }, cookie);
    try {
      for (const cat of job.categories.slice(job.done)) {
        const r = await scrapeOne(cookie, cat, job.city, job.country);
        t.done++;
        t.listings += r.listings;
        t.added += r.added;
        t.withEmail += r.withEmail;
        const { json: p } = await report();
        if (p.job?.status !== "running") {
          console.log(`▶ job #${job.id} was ${p.job?.status} — not continuing`);
          break;
        }
      }
      await report({ status: "complete" });
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      console.error(`✗ job #${job.id}: ${reason}`);
      const { json: p } = await report({ status: "error", error: reason }).catch(() => ({ json: {} }));
      // Out of tries: fail the run so GitHub emails the repo owner.
      if (p.job?.status === "error") process.exitCode = 1;
      // Either way this machine (and its IP) is done; a retry waits for a fresh one.
      return console.log(p.job?.status === "queued" ? `▶ job #${job.id} re-queued for a fresh machine` : "▶ stopping");
    }
  }
}

const cookie = await login();
if (peek) {
  // the 5-minute GitHub check: is anything queued? (cheap — no kit, no Chrome)
  const r = await fetch(`${base}/api/gmaps?queued=1`, { headers: { cookie } });
  if (!r.ok) throw new Error(`peek → ${r.status} ${(await r.text()).slice(0, 200)}`);
  const { queued } = await r.json();
  console.log(queued ? "▶ a google maps scan is queued" : "▶ nothing queued");
  if (process.env.GITHUB_OUTPUT) {
    const { appendFileSync } = await import("node:fs");
    appendFileSync(process.env.GITHUB_OUTPUT, `queued=${queued}\n`);
  }
  process.exit(0);
}
await run("engine.py", ["start"]);
if (worker) {
  await runWorker(cookie);
} else {
  const [keyword, place] = args;
  const comma = place?.lastIndexOf(",") ?? -1;
  if (!keyword || comma < 1) {
    console.error('usage: npm run gmaps -- "<business type>" "<City, Country>" [--grid 2-10] [--depth N] [--local]');
    process.exit(1);
  }
  await scrapeOne(cookie, keyword, place.slice(0, comma).trim(), place.slice(comma + 1).trim());
}
