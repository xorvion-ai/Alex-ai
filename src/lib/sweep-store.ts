"use client";

// Client-side singleton store for the Discover sweep. It lives OUTSIDE React so
// a running sweep — its polling loop, live feed, progress, and form — survives
// navigation between pages. Leave Discover for Leads and the sweep keeps going;
// come back and the scan is still running (or its final result is still shown),
// instead of the page resetting.

import { api, ApiError } from "@/lib/client";
import { DEFAULT_COUNTRY } from "@/lib/config";

export type FeedItem = {
  name: string;
  src: "G" | "OSM" | "TT" | "FSQ";
  meta: string;
  tag: "NO_SITE" | "SOCIAL";
};

export type Progress = {
  status: "running" | "stopped" | "complete";
  cursor: number;
  total: number;
  requests: number;
  scanned: number;
  added: number;
  quotaBlocked?: boolean;
  error?: string;
  partial?: boolean;
};

/** A Google Maps scan, run by the GitHub Actions worker (see api/gmaps). */
export type GmapsJob = {
  id: number;
  city: string;
  categories: string[];
  status: "queued" | "running" | "complete" | "stopped" | "error";
  done: number;
  listings: number;
  added: number;
  withEmail: number;
  error: string | null;
  createdAt: string;
  updatedAt: string;
};

type ServerSweep = Progress & {
  searchId: number;
  city: string;
  country: string | null;
  error: string | null;
  feed: FeedItem[];
  updatedAt: string;
};

export type SweepState = {
  country: string;
  city: string;
  keyword: string;
  catSel: Record<string, boolean>;
  srcSel: Record<string, boolean>;
  keyAvail: Record<string, boolean>;
  moreCats: boolean;
  running: boolean;
  doneState: "idle" | "done" | "stopped";
  feed: FeedItem[];
  prog: Progress | null;
  searchId: number | null;
  /** the last sweep stopped on errors, not by STOP — RESUME can carry it on */
  resumable: boolean;
  settingsLoaded: boolean;
  gmapsJob: GmapsJob | null;
  // A one-shot message for the page to surface as a toast (seq de-dupes it).
  toast: { msg: string; seq: number } | null;
};

let state: SweepState = {
  country: DEFAULT_COUNTRY,
  city: "",
  keyword: "",
  catSel: { restaurant: true, salon: true },
  srcSel: { osm: true, tomtom: true, foursquare: true, gmaps: false },
  keyAvail: { tomtom: true, foursquare: true },
  moreCats: false,
  running: false,
  doneState: "idle",
  feed: [],
  prog: null,
  searchId: null,
  resumable: false,
  settingsLoaded: false,
  gmapsJob: null,
  toast: null,
};

const listeners = new Set<() => void>();
function emit() {
  for (const l of listeners) l();
}
function set(patch: Partial<SweepState>) {
  state = { ...state, ...patch };
  emit();
}
function toast(msg: string) {
  set({ toast: { msg, seq: (state.toast?.seq ?? 0) + 1 } });
}

export function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}
export function getSnapshot(): SweepState {
  return state;
}

export const sweep = {
  setCountry: (v: string) => set({ country: v }),
  setCity: (v: string) => set({ city: v }),
  setKeyword: (v: string) => set({ keyword: v }),
  setMoreCats: (v: boolean) => set({ moreCats: v }),

  toggleCat(id: string) {
    if (id === "any") {
      set({ catSel: { any: true } });
      return;
    }
    const next = { ...state.catSel, [id]: !state.catSel[id] };
    delete next.any;
    if (!Object.values(next).some(Boolean)) return;
    set({ catSel: next });
  },

  toggleSource(k: string) {
    if (k !== "osm" && k !== "gmaps" && !state.keyAvail[k]) {
      toast(`${k} needs an API key — add it to .env (see .env.example)`);
      return;
    }
    set({ srcSel: { ...state.srcSel, [k]: !state.srcSel[k] } });
  },

  // Load defaults from settings once per browser session (not on every mount),
  // so returning to Discover never clobbers a configured/running sweep.
  async loadSettings() {
    if (state.settingsLoaded) return;
    set({ settingsLoaded: true });
    try {
      const r = await api<{
        settings: { defaultCountry: string; defaultCategories: string[] };
        keys: { tomtom: string | null; foursquare: string | null };
      }>("/api/settings");
      const sel: Record<string, boolean> = {};
      for (const c of r.settings.defaultCategories) sel[c] = true;
      const avail = { tomtom: !!r.keys.tomtom, foursquare: !!r.keys.foursquare };
      set({
        country: r.settings.defaultCountry,
        catSel: Object.keys(sel).length ? sel : state.catSel,
        keyAvail: avail,
        srcSel: { osm: true, tomtom: avail.tomtom, foursquare: avail.foursquare, gmaps: state.srcSel.gmaps },
      });
    } catch {
      // keep defaults if settings can't be read
    }
    // Reopening the app: pick up a sweep / Google Maps scan the server is still
    // running (or just finished) instead of showing an empty form.
    try {
      const r = await api<{ sweep: ServerSweep | null }>("/api/sweep/status");
      const sw = r.sweep;
      const recent = sw && Date.now() - new Date(sw.updatedAt).getTime() < 30 * 60_000;
      if (sw && !state.searchId && (sw.status === "running" || recent)) {
        applySweep(sw);
        if (sw.status === "running") {
          set({ running: true, doneState: "idle" });
          void watch(sw.searchId);
        }
      }
    } catch {}
    try {
      const r = await api<{ job: GmapsJob | null }>("/api/gmaps");
      const j = r.job;
      if (j && (j.status === "queued" || j.status === "running" || Date.now() - new Date(j.updatedAt).getTime() < 12 * 3600_000)) {
        set({ gmapsJob: j });
        if (j.status === "queued" || j.status === "running") void watchGmaps(j.id);
      }
    } catch {}
  },

  async toggle() {
    // STOP
    if (state.running) {
      const id = state.searchId;
      set({ running: false, doneState: "stopped", resumable: false });
      if (id)
        api("/api/sweep/stop", { method: "POST", body: JSON.stringify({ searchId: id }) }).catch(
          () => {},
        );
      return;
    }
    // START
    const cats = Object.keys(state.catSel).filter((k) => state.catSel[k]);
    const gmaps = !!state.srcSel.gmaps;
    const sources = Object.keys(state.srcSel).filter((k) => state.srcSel[k] && k !== "gmaps");
    if (!state.city.trim()) {
      toast("enter a city / area first");
      return;
    }
    if (!sources.length && !gmaps) {
      toast("pick at least one lead source");
      return;
    }
    if (gmaps) {
      if (cats.includes("any")) {
        toast("google maps needs a business type — pick one instead of “any”");
        return;
      }
      try {
        const r = await api<{ job: GmapsJob }>("/api/gmaps", {
          method: "POST",
          body: JSON.stringify({ city: state.city, country: state.country, categories: cats }),
        });
        set({ gmapsJob: r.job });
        toast("google maps scan queued — GitHub starts it within ~5–15 min, you can close the app");
        void watchGmaps(r.job.id);
      } catch (e) {
        toast(e instanceof Error ? e.message : "could not queue the google maps scan");
      }
      if (!sources.length) return;
    }
    set({ feed: [], prog: null, doneState: "idle", running: true, searchId: null, resumable: false });
    try {
      const start = await api<{ id: number; total: number; warning?: string }>("/api/sweep", {
        method: "POST",
        body: JSON.stringify({
          country: state.country,
          city: state.city,
          keyword: state.keyword,
          categories: cats,
          sources,
        }),
      });
      if (start.warning) toast(start.warning);
      // STOP pressed while the sweep was being created had no id to send
      if (!state.running) {
        api("/api/sweep/stop", { method: "POST", body: JSON.stringify({ searchId: start.id }) }).catch(() => {});
        return;
      }
      set({ searchId: start.id });
      await watch(start.id);
    } catch (e) {
      set({ running: false, doneState: "stopped" });
      if (e instanceof ApiError && e.quotaBlocked) toast("⛨ Quota Guardian stopped the sweep");
      else toast(e instanceof Error ? e.message : "sweep failed");
    }
  },

  /** Pick a stopped sweep back up where it left off, instead of starting over. */
  async resume() {
    const id = state.searchId;
    if (!id || state.running) return;
    set({ running: true, doneState: "idle", resumable: false });
    try {
      await api("/api/sweep/resume", { method: "POST", body: JSON.stringify({ searchId: id }) });
    } catch (e) {
      set({ running: false, doneState: "stopped", resumable: true });
      toast(e instanceof Error ? e.message : "could not resume");
      return;
    }
    await watch(id);
  },

  async stopGmaps() {
    const j = state.gmapsJob;
    if (!j) return;
    try {
      const r = await api<{ job: GmapsJob }>(`/api/gmaps/${j.id}/stop`, { method: "POST" });
      set({ gmapsJob: r.job });
    } catch (e) {
      toast(e instanceof Error ? e.message : "could not stop");
    }
  },
};

function applySweep(sw: ServerSweep) {
  set({
    searchId: sw.searchId,
    prog: {
      status: sw.status,
      cursor: sw.cursor,
      total: sw.total,
      requests: sw.requests,
      scanned: sw.scanned,
      added: sw.added,
      error: sw.error ?? undefined,
    },
    feed: sw.feed,
    city: state.city || sw.city,
  });
}

const POLL_MS = 3_000;

/**
 * Watch a sweep the SERVER is driving (see lib/sweep-drive.ts). Nothing here
 * moves it forward any more — closing the page, or the phone, leaves it running
 * on the server; reopening Discover attaches to it again. A failed poll just
 * waits and asks again. The loop reads the live module `state`, so STOP is seen
 * on the next tick.
 */
async function watch(searchId: number) {
  let lastError: string | null = null;
  while (state.running && state.searchId === searchId) {
    try {
      const r = await api<{ sweep: ServerSweep | null }>(`/api/sweep/status?id=${searchId}`);
      const sw = r.sweep;
      if (!sw) break;
      applySweep(sw);
      if (sw.error && sw.error !== lastError) {
        lastError = sw.error;
        toast(sw.error);
      }
      if (sw.status !== "running") {
        set({
          running: false,
          doneState: sw.status === "complete" ? "done" : "stopped",
          resumable: sw.status === "stopped" && sw.cursor < sw.total,
        });
        return;
      }
    } catch {
      // offline for a moment — the sweep carries on server-side regardless
    }
    await new Promise((res) => setTimeout(res, POLL_MS));
  }
}

/** Poll a queued / running Google Maps scan until it ends. */
async function watchGmaps(jobId: number) {
  for (;;) {
    await new Promise((res) => setTimeout(res, 10_000));
    if (state.gmapsJob?.id !== jobId) return;
    try {
      const r = await api<{ job: GmapsJob | null }>(`/api/gmaps?id=${jobId}`);
      if (!r.job) return;
      const was = state.gmapsJob.status;
      set({ gmapsJob: r.job });
      if (r.job.status !== "queued" && r.job.status !== "running") {
        if (was !== r.job.status) {
          toast(
            r.job.status === "complete"
              ? `google maps: ${r.job.added} new leads (${r.job.withEmail} with email)`
              : `google maps ${r.job.status}${r.job.error ? ` — ${r.job.error}` : ""}`,
          );
        }
        return;
      }
    } catch {}
  }
}
