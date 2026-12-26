"use client";

// Leads — split view: filterable list + full detail with 5 tabs. §Screen 6.

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import CountryDropdown from "@/components/CountryDropdown";
import { useToast } from "@/components/useToast";
import {
  ActivityDto,
  AnalysisDto,
  api,
  ApiError,
  categoryOf,
  chatName,
  instagramHandle,
  LeadDto,
  mapsHref,
  SRC_TAG,
  socialLinks,
  scoreColor,
  scoreLabel,
  timeAgo,
  whatsappStatus,
} from "@/lib/client";
import Flag from "@/components/Flag";
import { CATEGORIES } from "@/lib/categories";
import {
  ANY_COUNTRY,
  CHATGPT_DEMO_LINE,
  countryName,
  currencyOf,
  isEnglishCountry,
} from "@/lib/config";
import { friendlyName, PLACEHOLDERS, renderTemplate, templateEnFor, templateFor, templatize } from "@/lib/messages";

type Detail = { lead: LeadDto; analysis: AnalysisDto | null; activities: ActivityDto[] };

const FILTER_CATS = CATEGORIES.map((c) => c.id).slice(0, 5);

// Links that point at something the business posted or joined, not at the
// business: a Facebook group post, an Instagram reel. Not what a mockup needs.
const NOT_A_PROFILE = /\/(groups|posts|p|reels?|stories|story|photos?|watch|events|share)(\/|$)/i;

/**
 * One clean link per network for the image brief: the business's own profile,
 * never a post or a group, with tracking cut off — "?igshid=…&utm_source=qr"
 * says nothing about the brand and only clutters the prompt.
 */
function briefSocials(socials: string[] | null): string[] {
  const best: Partial<Record<"INSTAGRAM" | "FACEBOOK", string>> = {};
  for (const raw of socials ?? []) {
    const u = String(raw).trim();
    const kind = /instagram\.com|instagr\.am/i.test(u)
      ? "INSTAGRAM"
      : /facebook\.com|fb\.com|fb\.me/i.test(u)
        ? "FACEBOOK"
        : null;
    if (!kind || best[kind] || NOT_A_PROFILE.test(u)) continue;
    const url = /^https?:\/\//i.test(u) ? u : `https://${u.replace(/^\/+/, "")}`;
    // profile.php?id=… IS the profile, so its query has to stay
    best[kind] = /profile\.php/i.test(url) ? url : url.split(/[?#]/)[0].replace(/\/+$/, "");
  }
  return Object.entries(best).map(([k, v]) => `${k}: ${v}`);
}

type Filters = {
  search: string;
  country: string;
  city: string;
  cats: string[];
  source: "all" | "google" | "osm" | "tomtom" | "foursquare";
  ws: { none: boolean; social_only: boolean };
  minScore: number;
  verified: boolean;
  igOnly: boolean;
  /** the SOCIAL ONLY section (/social): leads with no phone, only a social page */
  social?: boolean;
};

// Where you were: the applied filters and the open lead. A phone browser often
// reloads the tab after a trip to WhatsApp — this puts you back on it.
const viewKey = (social: boolean) => (social ? "alex_social_view" : "alex_leads_view");
type SavedView = { f: Partial<Filters>; selId: number | null; idx: number };

function buildParams(f: Filters): string {
  const p = new URLSearchParams();
  if (f.search) p.set("search", f.search);
  if (countryName(f.country)) p.set("country", f.country);
  if (f.city) p.set("city", f.city);
  if (f.cats.length && !f.cats.includes("any")) p.set("category", f.cats.join(","));
  if (f.source !== "all") p.set("source", f.source);
  const ws = Object.entries(f.ws).filter(([, v]) => v).map(([k]) => k);
  if (ws.length === 1) p.set("ws", ws[0]);
  if (f.minScore > 0) p.set("minScore", String(f.minScore));
  if (f.verified) p.set("verified", "1");
  if (f.igOnly) p.set("instagram", "1");
  if (f.social) p.set("social", "1");
  return p.toString();
}

function LeadsInner({ saved, social }: { saved: SavedView | null; social: boolean }) {
  const sf = saved?.f ?? {};
  const searchParams = useSearchParams();
  const { flash, node: toastNode } = useToast();

  const [rows, setRows] = useState<LeadDto[]>([]);
  const [selId, setSelId] = useState<number | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [matchCount, setMatchCount] = useState<number | null>(null);
  const [busy, setBusy] = useState("");
  const [copied, setCopied] = useState("");
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [search, setSearch] = useState(sf.search ?? "");
  const [country, setCountry] = useState(sf.country ?? ANY_COUNTRY);
  const [cityF, setCityF] = useState(sf.city ?? "");
  const [cats, setCats] = useState<string[]>(sf.cats ?? ["any"]);
  const [source, setSource] = useState<Filters["source"]>(sf.source ?? "all");
  const [ws, setWs] = useState(sf.ws ?? { none: true, social_only: true });
  const [minScore, setMinScore] = useState(sf.minScore ?? 0);
  const [verified, setVerified] = useState(sf.verified ?? false);
  const [igOnly, setIgOnly] = useState(sf.igOnly ?? false);
  const [moreCats, setMoreCats] = useState(false);
  // FX: one fetch per page load (server caches for 12h), used by the CURRENCY card.
  const [inrPer, setInrPer] = useState<Record<string, number>>({});
  const [fxAt, setFxAt] = useState<string | null>(null);
  const [amount, setAmount] = useState("1");
  // Country WhatsApp templates (overrides; defaults live in messages.ts) and the
  // editable draft for the lead on screen.
  const [templates, setTemplates] = useState<Record<string, string>>({});
  const [templatesEn, setTemplatesEn] = useState<Record<string, string>>({});
  // Personal ChatGPT chat link — a setting, never in the repo.
  const [chatgptUrl, setChatgptUrl] = useState("");
  const [msgDraft, setMsgDraft] = useState("");
  const [enDraft, setEnDraft] = useState("");
  const [msgSaving, setMsgSaving] = useState(false);
  const [translating, setTranslating] = useState(false);

  const filterState: Filters = { search, country, city: cityF, cats, source, ws, minScore, verified, igOnly, social };
  // The filters behind the rows on screen — not the half-edited filter panel.
  const applied = useRef(filterState);

  // On phones the list and detail take turns, so auto-selecting the first lead
  // would drop the user straight into a detail view. 820px = the CSS breakpoint.
  const autoSelect = () => window.innerWidth > 820;

  const loadRows = useCallback(
    async (selectFirst = false, preferId: number | null = null) => {
      applied.current = filterState;
      const qs = buildParams(filterState);
      const r = await api<{ leads: LeadDto[] }>(`/api/leads${qs ? `?${qs}` : ""}`);
      setRows(r.leads);
      if (preferId) {
        // Deep link from the dashboard activity log: that lead is no longer in
        // the working list, but its detail must still open.
        setSelId(preferId);
      } else if (selectFirst || (selId != null && !r.leads.some((l) => l.id === selId))) {
        setSelId(r.leads[0]?.id ?? null);
      }
      return r.leads;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [search, country, cityF, cats, source, ws, minScore, verified, igOnly, selId],
  );

  useEffect(() => {
    const load = () =>
      api<{ inrPer: Record<string, number>; updatedAt: string | null }>("/api/fx")
        .then((r) => {
          setInrPer(r.inrPer ?? {});
          setFxAt(r.updatedAt ?? null);
        })
        .catch(() => {});
    load();
    // the server caches for 15 min, so poll at the same cadence to stay current
    const t = setInterval(load, 15 * 60 * 1000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    api<{
      settings: {
        messageTemplates?: Record<string, string>;
        messageTemplatesEn?: Record<string, string>;
        chatgptUrl?: string;
      };
    }>("/api/settings")
      .then((r) => {
        setTemplates(r.settings.messageTemplates ?? {});
        setTemplatesEn(r.settings.messageTemplatesEn ?? {});
        setChatgptUrl(r.settings.chatgptUrl ?? "");
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const want = Number(searchParams.get("sel")) || null;
    // A deep link opens once; drop it from the URL so a reload doesn't
    // replay it over wherever you have moved to since.
    if (want) window.history.replaceState(null, "", window.location.pathname);
    const back = saved?.selId;
    if (want || back == null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      loadRows(autoSelect(), want);
      return;
    }
    // Reopen the lead you were on — or, if it has left the list (contacted,
    // deleted), the one that took its place: the next one down.
    loadRows().then((leads) => {
      const i = Math.min(Math.max(saved!.idx, 0), leads.length - 1);
      setSelId((leads.find((l) => l.id === back) ?? leads[i])?.id ?? null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selId == null) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setDetail(null);
      return;
    }
    api<Detail>(`/api/leads/${selId}`)
      .then((d) => {
        setDetail(d);
      })
      .catch(() => setDetail(null));
  }, [selId]);

  // live match count while filter panel open
  useEffect(() => {
    if (!filtersOpen) return;
    const t = setTimeout(() => {
      api<{ count: number }>(`/api/leads?countOnly=1&${buildParams(filterState)}`)
        .then((r) => setMatchCount(r.count))
        .catch(() => {});
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filtersOpen, search, country, cityF, cats, source, ws, minScore, verified, igOnly]);

  // debounced search
  useEffect(() => {
    const t = setTimeout(() => loadRows(), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  function toggleCat(id: string) {
    setCats((prev) => {
      if (id === "any") return ["any"];
      const withoutAny = prev.filter((c) => c !== "any");
      const next = withoutAny.includes(id)
        ? withoutAny.filter((c) => c !== id)
        : [...withoutAny, id];
      return next.length ? next : ["any"];
    });
  }

  function copy(key: string, text: string) {
    navigator.clipboard?.writeText(text).catch(() => {});
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    setCopied(key);
    copiedTimer.current = setTimeout(() => setCopied(""), 1500);
  }

  async function act(
    key: string,
    fn: () => Promise<void>,
    doneMsg?: string,
  ): Promise<void> {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
      if (doneMsg) flash(doneMsg);
    } catch (e) {
      if (e instanceof ApiError && e.quotaBlocked) flash("⛨ Quota Guardian blocked this");
      else flash(e instanceof Error ? e.message : "failed");
    } finally {
      setBusy("");
    }
  }

  // Removing a lead (contacted / deleted / logged) must not bounce back to the
  // top of the list — step to the next row so you can keep working down it.
  const dropCurrent = () => {
    const i = rows.findIndex((r) => r.id === selId);
    const next = i >= 0 ? (rows[i + 1] ?? rows[i - 1] ?? null) : null;
    setRows((rs) => rs.filter((r) => r.id !== selId));
    setDetail(null);
    setSelId(next ? next.id : null);
  };

  const refreshDetail = async () => {
    if (selId == null) return;
    const d = await api<Detail>(`/api/leads/${selId}`);
    setDetail(d);
    setRows((rs) => rs.map((r) => (r.id === d.lead.id ? d.lead : r)));
  };

  const L = detail?.lead ?? null;
  const A = detail?.analysis ?? null;

  // The message for this lead: its country's template filled with its own data,
  // falling back to the AI-written local draft when that country has none.
  const countryTpl = L ? templateFor(templates, L.country) : null;
  const msgBase = L && countryTpl ? renderTemplate(countryTpl, L) : "";
  // The translation box mirrors the message being sent: the English twin of the
  // same country template, filled with the same lead. (TRANSLATE re-does it with
  // Gemini after an edit, or for a country with no twin yet.)
  // For an English-speaking country there is nothing to translate, so the box
  // mirrors the message being sent instead of keeping a second copy that drifts
  // (a stale saved twin was still quoting an old price while the message had a
  // new one). Everywhere else it is the country's English twin.
  const mirrorsMessage = isEnglishCountry(L?.country);
  const countryTplEn = L && !mirrorsMessage ? templateEnFor(templatesEn, L.country) : null;
  const enBase = L && countryTplEn ? renderTemplate(countryTplEn, L) : "";

  // Reset the editable draft whenever the lead (or its template) changes; an
  // edit lives until you move on, so it only ever affects this one lead.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    setMsgDraft(msgBase);
    setEnDraft(enBase);
    /* eslint-enable react-hooks/set-state-in-effect */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [L?.id, countryTpl, countryTplEn]);

  // Phone-only ‹ › stepping: walk the list without going back to it.
  const rowIndex = rows.findIndex((r) => r.id === selId);
  const stepLead = (delta: number) => {
    const next = rows[rowIndex + delta];
    if (next) setSelId(next.id);
  };

  useEffect(() => {
    const view: SavedView = { f: applied.current, selId, idx: rowIndex };
    try {
      localStorage.setItem(viewKey(social), JSON.stringify(view));
    } catch {}
  }, [rows, selId, rowIndex, social]);

  const waHref = (text: string) =>
    L && (L.phoneIntl || L.phone)
      ? `https://wa.me/${L.phoneIntl || L.phone!.replace(/\D/g, "")}?text=${encodeURIComponent(text)}`
      : null;

  // Gmail's compose window, pre-filled — the user only presses Send.
  const gmailHref = (text: string) =>
    L?.email
      ? `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(L.email)}&su=${encodeURIComponent(
          `A website for ${L.name}`,
        )}&body=${encodeURIComponent(text)}`
      : null;

  // SET: store the edit as this country's template, with this lead's own values
  // turned back into placeholders so the next lead gets its own details.
  const setCountryTemplate = async () => {
    if (!L?.country || !msgDraft.trim() || msgSaving) return;
    setMsgSaving(true);
    try {
      const next = { ...templates, [L.country]: templatize(msgDraft, L, countryTpl) };
      // An English-speaking country keeps no separate twin — saving one is what
      // let the two boxes drift apart. Clear any twin saved before this.
      const nextEn = mirrorsMessage
        ? Object.fromEntries(Object.entries(templatesEn).filter(([c]) => c !== L.country))
        : enDraft.trim()
          ? { ...templatesEn, [L.country]: templatize(enDraft, L, countryTplEn) }
          : templatesEn;
      await api("/api/settings", {
        method: "POST",
        body: JSON.stringify({ messageTemplates: next, messageTemplatesEn: nextEn }),
      });
      setTemplates(next);
      setTemplatesEn(nextEn);
      flash(`Template set for ${L.country} — every lead there uses it now`);
    } catch (e) {
      flash(e instanceof Error ? e.message : "could not save the template");
    } finally {
      setMsgSaving(false);
    }
  };

  const analyzeAction = () =>
    act("analyze", async () => {
      const r = await api<{ score: number; dropped?: boolean; foundSite?: string }>(
        `/api/leads/${selId}/analyze`,
        { method: "POST" },
      );
      if (r.foundSite) {
        // The server already deleted it (a real website means it isn't a lead).
        dropCurrent();
        flash(`Deleted — already has a website (${r.foundSite})`);
        return;
      }
      await refreshDetail();
      flash("Analysis complete ✓");
    });

  const contactedAction = (doneMsg = "Moved to the contacted list ✓") =>
    act(
      "contacted",
      async () => {
        await api(`/api/leads/${selId}/contacted`, { method: "POST" });
        // The record keeps it out of the working list; move to the next lead.
        dropCurrent();
      },
      doneMsg,
    );

  const deleteAction = () => {
    if (!L) return;
    if (!window.confirm(`Delete "${L.name}" permanently?

This removes the lead from the app for good.`)) return;
    act(
      "delete",
      async () => {
        await api(`/api/leads/${selId}`, { method: "DELETE" });
        dropCurrent();
      },
      "Lead deleted",
    );
  };

  // The lead as a business brief: who the business is, where, how to reach it,
  // what it does — and none of Alex.ai's own working notes (score, currency,
  // call script, raw data). COPY copies it; MAKE IMAGE copies it with the
  // demo-image request added last, for the image chat.
  const businessBrief = (withImageRequest: boolean) => {
    if (!L) return "";
    const place = [L.city, L.country].filter(Boolean).join(", ");
    const lines: (string | false | null | undefined)[] = [
      `BUSINESS NAME: ${friendlyName(L.name)}`,
      categoryOf(L) && `BUSINESS TYPE: ${categoryOf(L)}`,
      L.address && `ADDRESS: ${L.address}`,
      place && `CITY / COUNTRY: ${place}`,
      L.phone && `PHONE: ${L.phone}`,
      L.rating != null && L.rating > 0 && `RATING: ★ ${L.rating}${L.reviewCount ? ` (${L.reviewCount} reviews)` : ""}`,
      L.hours && `OPENING HOURS: ${L.hours}`,
      ...briefSocials(L.socials),
    ];
    if (A) {
      lines.push(
        ``,
        `ABOUT THE BUSINESS`,
        A.businessProfile,
        ``,
        `WHAT THE WEBSITE SHOULD SHOW`,
        A.sitePlan.contentAngle,
        `Pages: ${A.sitePlan.suggestedPages.join(", ")}`,
      );
    }
    if (withImageRequest) lines.push(``, CHATGPT_DEMO_LINE);
    return lines.filter((l): l is string => typeof l === "string").join("\n");
  };

  const planCopyText = () =>
    L && A
      ? [
          `Build a simple, mobile-first website for this small business:`,
          ``,
          `BUSINESS: ${L.name}`,
          `CATEGORY: ${categoryOf(L) ?? "?"}`,
          `ADDRESS: ${L.address ?? "?"}${L.city ? `, ${L.city}` : ""}${L.country ? `, ${L.country}` : ""}`,
          `PHONE: ${L.phone ?? "?"}`,
          `HOURS: ${L.hours ?? "?"}`,
          L.rating ? `GOOGLE RATING: ${L.rating}★ (${L.reviewCount} reviews)` : "",
          ``,
          `PROFILE: ${A.businessProfile}`,
          ``,
          `CONTENT ANGLE: ${A.sitePlan.contentAngle}`,
          ``,
          `SELLING POINTS:`,
          ...A.sitePlan.sellingPoints.map((p) => `- ${p}`),
          ``,
          `PAGES: ${A.sitePlan.suggestedPages.join(", ")}`,
        ]
          .filter((l) => l !== "")
          .join("\n")
      : "";

  const dataPairs: [string, string][] = L
    ? [
        ["source", { google: "google_maps", tomtom: "tomtom", osm: "openstreetmap", foursquare: "foursquare" }[L.source]],
        ["source_id", L.sourceId],
        ["category", categoryOf(L) ?? "—"],
        ["price_level", L.priceLevel ?? "—"],
        ["address", L.address ?? "—"],
        ["phone", L.phone ?? "—"],
        // only scraper leads ever have one — no empty row for everyone else
        ...(L.email ? [["email", L.email] as [string, string]] : []),
        ["rating", L.rating ? `${L.rating} ★` : "—"],
        ["reviews", L.reviewCount != null ? String(L.reviewCount) : "—"],
        ["website_status", L.websiteStatus],
        [
          "verified_no_site",
          L.verifiedNoWebsite == null
            ? "null — not checked"
            : `${L.verifiedNoWebsite} · ${timeAgo(L.verifiedAt)}`,
        ],
        ["whatsapp", whatsappStatus(L).label],
        ["hours", L.hours ?? "—"],
        ["language_hint", L.languageHint ?? "—"],
        ["first_seen", L.firstSeenAt?.slice(0, 10) ?? "—"],
        ["last_refreshed", `${L.lastRefreshedAt?.slice(0, 10)} (${timeAgo(L.lastRefreshedAt)})`],
        ["socials", (L.socials ?? []).join(" · ") || "—"],
        ["map", mapsHref(L) ?? "—"],
      ]
    : [];

  const segBtn = (on: boolean) =>
    ({
      flex: 1,
      textAlign: "center" as const,
      padding: "5px 0",
      borderRadius: 4,
      cursor: "pointer",
      background: on ? "var(--green-bg)" : "var(--field)",
      color: on ? "var(--green)" : "var(--sec)",
      border: `1px solid ${on ? "var(--green-border)" : "var(--border)"}`,
    });

  // Its own section under the action buttons — one compact strip, visible on
  // both tabs: today's rate for the lead's currency plus a converter.
  const currencyBar = () => {
    if (!L) return null;
    const { cur, sym } = currencyOf(L.country);
    const rate = cur === "INR" ? 1 : inrPer[cur];
    const n = Number(amount.replace(/,/g, ""));
    const inr = rate && Number.isFinite(n) ? n * rate : null;
    // rates need decimals (1 HUF = ₹0.30), converted totals don't (₹1,19,070)
    const rateStr = rate?.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: rate < 1 ? 4 : 2 });
    const money = (v: number) =>
      v.toLocaleString("en-IN", { maximumFractionDigits: v < 100 ? 2 : 0 });
    return (
      <div
        className="card mono"
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "8px 14px",
          padding: "10px 13px",
          marginTop: 14,
          fontSize: 11.5,
          fontWeight: 500,
        }}
      >
        <span className="lbl" style={{ fontSize: 9.5 }}>CURRENCY · {cur}</span>
        {rate ? (
          <>
            <span style={{ color: "var(--text)", fontSize: 12.5 }}>
              1 {cur} = <span style={{ color: "var(--green)" }}>₹{rateStr}</span>
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <span style={{ color: "var(--sec)" }}>{sym}</span>
              <input
                className="input in-panel mono"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                style={{ width: 90, padding: "5px 7px", fontSize: 11.5 }}
              />
              <span style={{ color: "var(--muted)" }}>=</span>
              <span style={{ color: "var(--green)", fontSize: 12.5 }}>
                {inr == null ? "—" : `₹${money(inr)}`}
              </span>
            </span>
            <span style={{ flex: 1 }} />
            <span style={{ color: "var(--faint)", fontSize: 9.5 }}>
              live market rate · {fxAt ? timeAgo(fxAt) : "—"}
            </span>
          </>
        ) : (
          <span style={{ color: "var(--faint)" }}>rate unavailable</span>
        )}
      </div>
    );
  };

  // The message that actually gets sent: this country's template filled with the
  // lead's own details, editable first. Countries with no template yet start
  // blank — type one, press SET, and every lead there inherits the wording.
  const messageCard = () => {
    if (!L) return null;
    return (
                    <div className="card">
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "9px 13px", borderBottom: "1px solid var(--border)", alignItems: "center" }}>
                        <span className="mono" style={{ fontSize: 9.5, fontWeight: 600, color: "var(--sec)" }}>
                          WHATSAPP MESSAGE ·{" "}
                          {countryTpl
                            ? `${L.country?.toUpperCase()} TEMPLATE`
                            : `NO ${L.country?.toUpperCase() ?? "COUNTRY"} TEMPLATE YET — WRITE ONE AND PRESS SET`}
                        </span>
                        <div style={{ flex: 1 }} />
                        {msgDraft !== msgBase && (
                          <span
                            className="mono"
                            onClick={() => setMsgDraft(msgBase)}
                            style={{ fontSize: 10, fontWeight: 600, color: "var(--muted)", cursor: "pointer" }}
                          >
                            RESET
                          </span>
                        )}
                        <span className="mono" style={{ fontSize: 10, fontWeight: 600, color: "var(--green)", cursor: "pointer" }} onClick={() => copy("lo", msgDraft)}>
                          {copied === "lo" ? "COPIED ✓" : "COPY"}
                        </span>
                      </div>
                      <div style={{ padding: 13 }}>
                        <textarea
                          className="input in-panel"
                          value={msgDraft}
                          onChange={(e) => setMsgDraft(e.target.value)}
                          rows={12}
                          style={{ fontSize: 12.5, lineHeight: 1.6, color: "var(--body)", resize: "vertical", fontFamily: "var(--font-sg)" }}
                        />
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
                          <a
                            className="btn-green"
                            href={waHref(msgDraft) ?? undefined}
                            target="_blank"
                            rel="noreferrer"
                            style={{
                              padding: "9px 18px",
                              fontSize: 12,
                              textDecoration: "none",
                              opacity: waHref(msgDraft) ? 1 : 0.4,
                              pointerEvents: waHref(msgDraft) ? undefined : "none",
                            }}
                          >
                            ➤ SEND ON WHATSAPP
                          </a>
                          {gmailHref(msgDraft) && (
                            <a
                              className="btn-outline mono"
                              href={gmailHref(msgDraft)!}
                              target="_blank"
                              rel="noreferrer"
                              title={`Opens Gmail with this message to ${L.email}`}
                              style={{ padding: "9px 14px", fontSize: 11, textDecoration: "none" }}
                            >
                              ✉ MAIL
                            </a>
                          )}
                          <div
                            className="btn-outline mono"
                            onClick={setCountryTemplate}
                            title="Save this wording as the template for every lead in this country"
                            style={{ padding: "9px 14px", fontSize: 11, opacity: L.country && msgDraft.trim() ? 1 : 0.4 }}
                          >
                            {msgSaving ? "SAVING…" : `SET AS ${L.country?.toUpperCase() ?? "COUNTRY"} TEMPLATE`}
                          </div>
                        </div>
                        <div className="mono" style={{ fontSize: 9.5, color: "var(--faint)", marginTop: 9, lineHeight: 1.6 }}>
                          edit freely — SEND uses what you see, and only this lead. SET saves the wording
                          for every {L.country ?? "country"} lead (your {PLACEHOLDERS.join(" ")} are kept
                          per lead).
                        </div>
                      </div>
                    </div>
    );
  };

  const translateDraft = async () => {
    if (!msgDraft.trim() || translating) return;
    setTranslating(true);
    try {
      const r = await api<{ english: string }>("/api/translate", {
        method: "POST",
        body: JSON.stringify({ text: msgDraft }),
      });
      setEnDraft(r.english);
    } catch (e) {
      if (e instanceof ApiError && e.quotaBlocked) flash("⛨ Quota Guardian blocked the translation");
      else flash(e instanceof Error ? e.message : "translation failed");
    } finally {
      setTranslating(false);
    }
  };

  const railCard = (title: string, children: React.ReactNode) => (
    <div className="card" style={{ padding: "12px 13px" }}>
      <div className="lbl" style={{ fontSize: 9.5, marginBottom: 7 }}>{title}</div>
      {children}
    </div>
  );

  return (
    // On phones the list and the detail take turns: `sel` hides the list once a
    // lead is picked (see the max-width rules in globals.css).
    <div className={`split swap${selId ? " sel" : ""}`}>
      {/* LEFT: list */}
      <div className="pane-side">
        <div style={{ padding: "14px 16px 12px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              className="input mono"
              style={{ flex: 1, minWidth: 0, padding: "8px 10px", fontSize: 12.5 }}
              placeholder="/ search name, phone, area"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <div
              className="mono"
              onClick={() => setFiltersOpen((o) => !o)}
              style={{
                background: "var(--green-bg)",
                border: "1px solid var(--green-border)",
                borderRadius: 6,
                padding: "8px 12px",
                fontSize: 11,
                fontWeight: 600,
                color: "var(--green)",
                cursor: "pointer",
              }}
            >
              FILTERS {filtersOpen ? "▴" : "▾"}
            </div>
            <a
              className="mono"
              href={`/api/leads/export?${buildParams(filterState)}`}
              title="Download all leads as a CSV (opens in Excel)"
              style={{
                background: "var(--panel)",
                border: "1px solid var(--border-hover)",
                borderRadius: 6,
                padding: "8px 12px",
                fontSize: 11,
                fontWeight: 600,
                color: "var(--text)",
                cursor: "pointer",
                textDecoration: "none",
                whiteSpace: "nowrap",
              }}
            >
              CSV ↓
            </a>
          </div>

          {filtersOpen && (
            <div className="card" style={{ marginTop: 10, padding: 12, borderRadius: 8 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                <div>
                  <div className="lbl" style={{ fontSize: 9, marginBottom: 4 }}>COUNTRY</div>
                  <CountryDropdown value={country} onChange={setCountry} small inPanel anyOption />
                </div>
                <div>
                  <div className="lbl" style={{ fontSize: 9, marginBottom: 4 }}>CITY / AREA</div>
                  <input
                    className="input in-panel"
                    style={{ padding: "7px 9px", fontSize: 12, borderRadius: 5 }}
                    placeholder="any"
                    value={cityF}
                    onChange={(e) => setCityF(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ marginTop: 10 }}>
                <div className="lbl" style={{ fontSize: 9, marginBottom: 5 }}>BUSINESS TYPE</div>
                <div className="mono" style={{ display: "flex", flexWrap: "wrap", gap: 5, fontSize: 10, fontWeight: 500 }}>
                  {["any", ...(moreCats ? CATEGORIES.map((c) => c.id).filter((c) => c !== "any") : FILTER_CATS.filter((c) => c !== "any"))].map((id) => (
                    <span
                      key={id}
                      className={`chip in-panel${cats.includes(id) ? " on" : ""}`}
                      onClick={() => toggleCat(id)}
                    >
                      {id}
                      {cats.includes(id) && id !== "any" ? " ×" : ""}
                    </span>
                  ))}
                  <span
                    style={{ padding: "4px 9px", color: "var(--muted)", cursor: "pointer" }}
                    onClick={() => setMoreCats((m) => !m)}
                  >
                    {moreCats ? "− less" : `+ ${CATEGORIES.length - FILTER_CATS.length} more`}
                  </span>
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 10 }}>
                <div>
                  <div className="lbl" style={{ fontSize: 9, marginBottom: 5 }}>SOURCE</div>
                  <div className="mono" style={{ display: "flex", gap: 4, fontSize: 10, fontWeight: 600 }}>
                    {(["all", "google", "osm", "tomtom", "foursquare"] as const).map((k) => (
                      <span key={k} style={segBtn(source === k)} onClick={() => setSource(k)}>
                        {k === "all" ? "ALL" : SRC_TAG[k]}
                      </span>
                    ))}
                  </div>
                </div>
                <div>
                  <div className="lbl" style={{ fontSize: 9, marginBottom: 5 }}>WEBSITE STATUS</div>
                  <div className="mono" style={{ display: "flex", gap: 4, fontSize: 10, fontWeight: 600 }}>
                    {(["none", "social_only"] as const).map((k) => (
                      <span
                        key={k}
                        style={segBtn(ws[k])}
                        onClick={() =>
                          setWs((w) => {
                            const next = { ...w, [k]: !w[k] };
                            return next.none || next.social_only ? next : w;
                          })
                        }
                      >
                        {k === "none" ? "NONE" : "SOCIAL"}
                      </span>
                    ))}
                  </div>
                </div>
              </div>

              <div
                className="mono"
                style={{ display: "flex", alignItems: "center", gap: 14, marginTop: 12, fontSize: 10.5, fontWeight: 500, color: "var(--sec)" }}
              >
                <span>
                  SCORE ≥ <span style={{ color: "var(--text)" }}>{minScore}</span>
                </span>
                <input
                  type="range"
                  className="slider"
                  style={{ flex: 1 }}
                  min={0}
                  max={100}
                  step={5}
                  value={minScore}
                  onChange={(e) => setMinScore(Number(e.target.value))}
                />
                <span
                  style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer" }}
                  onClick={() => setVerified((v) => !v)}
                >
                  <span
                    style={{
                      width: 24,
                      height: 13,
                      borderRadius: 7,
                      background: verified ? "var(--green-border)" : "var(--border)",
                      position: "relative",
                      display: "inline-block",
                    }}
                  >
                    <span
                      style={{
                        position: "absolute",
                        [verified ? "right" : "left"]: 1,
                        top: 1,
                        width: 11,
                        height: 11,
                        borderRadius: "50%",
                        background: verified ? "var(--green)" : "var(--muted)",
                      }}
                    />
                  </span>
                  VERIFIED ✓
                </span>
                <span
                  className={`chip in-panel${igOnly ? " on" : ""}`}
                  onClick={() => setIgOnly((v) => !v)}
                  title="Only leads that have an Instagram profile — the DM queue"
                  style={{ fontSize: 9.5 }}
                >
                  INSTAGRAM ONLY
                </span>
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <div
                  className="btn-green mono"
                  style={{ flex: 1, padding: "7px 0", fontSize: 11, borderRadius: 5 }}
                  onClick={() => {
                    loadRows(autoSelect());
                    setFiltersOpen(false);
                  }}
                >
                  APPLY{matchCount != null ? ` — ${matchCount} MATCH` : ""}
                </div>
                <div
                  className="btn-outline"
                  style={{ padding: "7px 12px", fontSize: 11, borderRadius: 5 }}
                  onClick={() => {
                    setCountry(ANY_COUNTRY);
                    setCityF("");
                    setCats(["any"]);
                    setSource("all");
                    setWs({ none: true, social_only: true });
                    setMinScore(0);
                    setVerified(false);
                    setIgOnly(false);
                  }}
                >
                  RESET
                </div>
                <a
                  className="btn-outline"
                  style={{ padding: "7px 12px", fontSize: 11, borderRadius: 5 }}
                  href={`/api/leads/export?${buildParams(filterState)}`}
                >
                  CSV ↓
                </a>
              </div>
            </div>
          )}
        </div>

        <div style={{ flex: 1, overflow: "auto" }}>
          {rows.map((r) => {
            const on = r.id === selId;
            return (
              <div
                key={r.id}
                className="hover-row-light"
                onClick={() => setSelId(r.id)}
                style={{
                  display: "flex",
                  gap: 10,
                  alignItems: "center",
                  padding: "11px 16px",
                  borderBottom: "1px solid var(--hairline)",
                  cursor: "pointer",
                  background: on ? "var(--panel)" : undefined,
                  borderLeft: on ? "2px solid var(--green)" : "2px solid transparent",
                }}
              >
                <div className="mono" style={{ fontSize: 14, fontWeight: 700, color: scoreColor(r.score), width: 30, flex: "none" }}>
                  {r.score ?? "—"}
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    <Flag country={r.country} size={17} />
                    {r.name}{" "}
                    <span
                      className="mono"
                      style={{
                        fontSize: 8,
                        fontWeight: 600,
                        color: `var(--${r.source})`,
                        border: `1px solid var(--${r.source}-bd)`,
                        borderRadius: 3,
                        padding: "1px 4px",
                        verticalAlign: 2,
                      }}
                    >
                      {SRC_TAG[r.source]}
                    </span>
                    {whatsappStatus(r).level === "yes" && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 8,
                          fontWeight: 600,
                          color: "var(--green)",
                          border: "1px solid var(--green-border)",
                          borderRadius: 3,
                          padding: "1px 4px",
                          verticalAlign: 2,
                          marginLeft: 4,
                        }}
                      >
                        WA
                      </span>
                    )}
                    {r.isDemo && (
                      <span
                        className="mono"
                        style={{
                          fontSize: 8,
                          fontWeight: 600,
                          color: "var(--amber)",
                          border: "1px solid #52452a",
                          borderRadius: 3,
                          padding: "1px 4px",
                          verticalAlign: 2,
                          marginLeft: 4,
                        }}
                      >
                        DEMO
                      </span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--sec)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {[
                      categoryOf(r),
                      r.rating ? `★${r.rating}·${r.reviewCount}` : null,
                      r.area ?? r.city,
                      r.verifiedNoWebsite ? "verified ✓" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </div>
                </div>
                <div
                  className="mono"
                  style={{
                    fontSize: 9,
                    fontWeight: 500,
                    color: r.websiteStatus === "social_only" ? "var(--amber)" : "var(--faint)",
                    flex: "none",
                  }}
                >
                  {r.websiteStatus === "social_only" ? "SOCIAL" : "NO_SITE"}
                </div>
              </div>
            );
          })}
          {rows.length === 0 && (
            <div className="mono" style={{ padding: 20, fontSize: 11, color: "var(--faint)" }}>
              no leads match — run a sweep in Discover or reset filters
            </div>
          )}
        </div>
      </div>

      {/* RIGHT: detail */}
      <div className="pane-main">
        {!L ? (
          <div style={{ height: "100%", display: "grid", placeItems: "center" }}>
            <div className="mono" style={{ fontSize: 12, color: "var(--muted)" }}>
              {selId != null ? "loading lead…" : "select a lead — or discover new ones"}
            </div>
          </div>
        ) : (
          <>
            <div style={{ padding: "20px 24px 0" }}>
              <div
                className="mono lead-nav"
              >
                <span onClick={() => setSelId(null)} style={{ color: "var(--green)", cursor: "pointer" }}>
                  ← ALL LEADS
                </span>
                <span style={{ flex: 1 }} />
                {([-1, 1] as const).map((d) => {
                  const target = rows[rowIndex + d];
                  return (
                    <span
                      key={d}
                      onClick={() => stepLead(d)}
                      title={d < 0 ? "previous lead" : "next lead"}
                      style={{
                        border: "1px solid var(--border-hover)",
                        borderRadius: 5,
                        padding: "4px 11px",
                        fontSize: 13,
                        color: target ? "var(--text)" : "var(--faint)",
                        cursor: target ? "pointer" : "default",
                        userSelect: "none",
                      }}
                    >
                      {d < 0 ? "‹" : "›"}
                    </span>
                  );
                })}
                <span style={{ color: "var(--muted)", fontWeight: 500 }}>
                  {rowIndex >= 0 ? `${rowIndex + 1}/${rows.length}` : ""}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "flex-start", gap: 18 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="mono" style={{ fontSize: 10, fontWeight: 500, color: "var(--muted)", marginBottom: 6 }}>
                    LEAD_{String(L.id).padStart(4, "0")} · {L.status.toUpperCase()} · source:{" "}
                    {L.source === "osm" ? "OSM" : L.source.toUpperCase()} · refreshed {timeAgo(L.lastRefreshedAt)} ⟳
                    {L.verifiedNoWebsite ? " · VERIFIED_NO_WEBSITE ✓" : ""}
                    {L.isDemo && <span style={{ color: "var(--amber)" }}> · DEMO_LEAD — archive me when done exploring</span>}
                  </div>
                  <div className="lead-title">
                    <Flag country={L.country} size={22} />
                    <span className="lead-name">{L.name}</span>
                    <span
                      className="mono"
                      title="Copy the business details — name, address, phone, what it does"
                      onClick={() => copy("all", businessBrief(false))}
                      style={{
                        flex: "none",
                        border: `1px solid ${copied === "all" ? "var(--green-border)" : "var(--border-hover)"}`,
                        background: copied === "all" ? "var(--green-bg)" : "transparent",
                        color: copied === "all" ? "var(--green)" : "var(--sec)",
                        borderRadius: 5,
                        padding: "3px 8px",
                        fontSize: 11,
                        fontWeight: 600,
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                    >
                      {copied === "all" ? "COPIED ✓" : "⧉ COPY"}
                    </span>
                    {chatgptUrl && <span
                      className="mono"
                      title={`Copy the business details + the demo-image request, open your ${chatName(chatgptUrl)} chat, and mark the lead contacted`}
                      onClick={() => {
                        copy("gpt", businessBrief(true));
                        // opened synchronously or the browser blocks the popup
                        window.open(chatgptUrl, "_blank", "noopener");
                        // asking for the mockup means this lead is being worked,
                        // so it moves to the CONTACTED LIST straight away
                        contactedAction(`Copied & marked contacted — paste it into ${chatName(chatgptUrl)}`);
                      }}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        flex: "none",
                        border: `1px solid ${copied === "gpt" ? "var(--green-border)" : "var(--border-hover)"}`,
                        background: copied === "gpt" ? "var(--green-bg)" : "transparent",
                        color: copied === "gpt" ? "var(--green)" : "var(--sec)",
                        borderRadius: 5,
                        padding: "3px 8px",
                        fontSize: 11,
                        fontWeight: 600,
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                    >
                      {/* a picture: the button exists to get the demo-website image */}
                      <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" style={{ flex: "none" }}>
                        <g fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <rect x="3" y="4" width="18" height="16" rx="2" />
                          <circle cx="8.5" cy="9.5" r="1.6" />
                          <path d="M21 16l-5-5-9 9" />
                        </g>
                      </svg>
                      {copied === "gpt" ? "COPIED ✓" : "MAKE IMAGE"}
                    </span>}
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--sec)", marginTop: 4 }}>
                    {[categoryOf(L), L.address, L.rating ? `★ ${L.rating} (${L.reviewCount})` : null, L.priceLevel]
                      .filter(Boolean)
                      .join(" · ")}
                    {mapsHref(L) && (
                      <>
                        {" · "}
                        <a href={mapsHref(L)!} target="_blank" rel="noreferrer">
                          maps ↗
                        </a>
                      </>
                    )}
                  </div>
                </div>
                <div
                  style={{
                    flex: "none",
                    textAlign: "center",
                    background: "var(--panel)",
                    border: "1px solid var(--green-border)",
                    borderRadius: 8,
                    padding: "10px 18px",
                  }}
                >
                  <div className="mono" style={{ fontSize: 34, fontWeight: 700, color: scoreColor(L.score), lineHeight: 1 }}>
                    {L.score ?? "—"}
                  </div>
                  <div className="mono" style={{ fontSize: 9, fontWeight: 600, color: "var(--sec)", marginTop: 2 }}>
                    {scoreLabel(L.score)}
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
                {(L.phoneIntl || L.phone) && (
                  <a
                    // Always available so any number can be manually checked —
                    // WhatsApp opens the chat or says "not on WhatsApp". Prefer
                    // the international number; fall back to the phone's digits.
                    href={`https://wa.me/${L.phoneIntl || L.phone!.replace(/\D/g, "")}`}
                    target="_blank"
                    rel="noreferrer"
                    className="btn-green"
                    style={{ padding: "8px 16px", fontSize: 12, fontFamily: "var(--font-sg)", fontWeight: 600 }}
                  >
                    WHATSAPP
                  </a>
                )}
                {/* Some shops publish two lines and answer only one — the second
                    number gets its own button rather than being thrown away. */}
                {L.phoneAlt && (
                  <a
                    href={`https://wa.me/${L.phoneAlt}`}
                    target="_blank"
                    rel="noreferrer"
                    title={`Second number on this listing: +${L.phoneAlt}`}
                    style={{
                      border: "1px solid var(--green-border)",
                      background: "transparent",
                      borderRadius: 6,
                      padding: "8px 16px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--green)",
                      textDecoration: "none",
                      cursor: "pointer",
                      fontFamily: "var(--font-sg)",
                    }}
                  >
                    WHATSAPP 2
                  </a>
                )}
                {socialLinks(L).map((sl) => (
                  <a
                    key={sl.kind}
                    href={sl.url}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      border: `1px solid ${sl.kind === "facebook" ? "var(--google-bd)" : "var(--osm-bd)"}`,
                      borderRadius: 6,
                      padding: "8px 16px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: sl.kind === "facebook" ? "var(--google)" : "var(--osm)",
                      textDecoration: "none",
                      cursor: "pointer",
                    }}
                  >
                    {sl.kind === "facebook" ? "FACEBOOK ↗" : "INSTAGRAM ↗"}
                  </a>
                ))}
                {instagramHandle(L) && (
                  <a
                    href={`https://ig.me/m/${instagramHandle(L)}`}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => copy("ig", msgDraft)}
                    title="Copies the message and opens the Instagram DM thread — paste, attach the mockup, send"
                    style={{
                      border: "1px solid var(--osm-bd)",
                      background: copied === "ig" ? "var(--green-bg)" : "transparent",
                      borderRadius: 6,
                      padding: "8px 16px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: copied === "ig" ? "var(--green)" : "var(--osm)",
                      textDecoration: "none",
                      cursor: "pointer",
                    }}
                  >
                    {copied === "ig" ? "COPIED \u2014 PASTE IN DM" : "\u2709 INSTAGRAM DM"}
                  </a>
                )}
                {L.phone && (
                  <a
                    // dial the international form when we have it — some sources
                    // store the display number in a format that dials wrong
                    href={`tel:${L.phoneIntl ? `+${L.phoneIntl}` : L.phone.replace(/\s/g, "")}`}
                    style={{
                      border: "1px solid var(--border-hover)",
                      borderRadius: 6,
                      padding: "8px 16px",
                      fontSize: 12,
                      fontWeight: 600,
                      color: "var(--text)",
                      textDecoration: "none",
                      cursor: "pointer",
                    }}
                  >
                    CALL {L.phone}
                  </a>
                )}
                <div style={{ flex: 1 }} />
                <div
                  onClick={() => contactedAction()}
                  title="Move this lead to the CONTACTED LIST on the dashboard"
                  style={{
                    border: "1px solid var(--green-border)",
                    background: "var(--green-bg)",
                    borderRadius: 6,
                    padding: "8px 16px",
                    fontSize: 12,
                    fontWeight: 600,
                    color: "var(--green)",
                    cursor: "pointer",
                  }}
                >
                  {busy === "contacted" ? "SAVING…" : "✓ CONTACTED"}
                </div>
                <div
                  onClick={deleteAction}
                  title="Delete this lead permanently"
                  style={{
                    border: "1px solid #52302f",
                    borderRadius: 6,
                    padding: "8px 16px",
                    fontSize: 12,
                    fontWeight: 600,
                    color: "#e0776f",
                    cursor: "pointer",
                  }}
                >
                  {busy === "delete" ? "DELETING…" : "🗑 DELETE"}
                </div>
              </div>

              {currencyBar()}
            </div>

            {/* WHATSAPP MESSAGE + ENGLISH TRANSLATION — first thing you see */}
            {(
              <div className="cols" style={{ padding: "16px 24px 0" }}>
                <div style={{ flex: 1.25, minWidth: 0 }}>{messageCard()}</div>
                <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="card">
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, padding: "9px 13px", borderBottom: "1px solid var(--border)", alignItems: "center" }}>
                        <span className="mono" style={{ fontSize: 9.5, fontWeight: 600, color: "var(--sec)" }}>
                          ENGLISH · WHAT THE MESSAGE SAYS
                        </span>
                        <div style={{ flex: 1 }} />
                        <span
                          className="mono"
                          onClick={translateDraft}
                          title="Translate exactly what is in the message box right now (1 Gemini call)"
                          style={{ fontSize: 10, fontWeight: 600, color: "var(--amber)", cursor: "pointer" }}
                        >
                          {translating ? "TRANSLATING…" : "↻ TRANSLATE"}
                        </span>
                        <span className="mono" style={{ fontSize: 10, fontWeight: 600, color: "var(--green)", cursor: "pointer" }} onClick={() => copy("en", enDraft)}>
                          {copied === "en" ? "COPIED ✓" : "COPY"}
                        </span>
                      </div>
                      <div style={{ padding: 13 }}>
                        <textarea
                          className="input in-panel"
                          value={mirrorsMessage ? msgDraft : enDraft}
                          onChange={(e) => setEnDraft(e.target.value)}
                          readOnly={mirrorsMessage}
                          rows={12}
                          placeholder="press ↻ TRANSLATE to render the message above in English"
                          style={{ fontSize: 12.5, lineHeight: 1.6, color: "var(--body)", resize: "vertical", fontFamily: "var(--font-sg)" }}
                        />
                        <div className="mono" style={{ fontSize: 9.5, color: "var(--faint)", marginTop: 9, lineHeight: 1.6 }}>
                          {mirrorsMessage
                            ? `${L.country} already speaks English — this mirrors the message box exactly, so the two can never disagree.`
                            : "this is the same message, in English — SET saves both sides for the country"}
                        </div>
                      </div>
                    </div>
                </div>
              </div>
            )}

            {/* ANALYSIS */}
            {A ? (
                <div className="cols" style={{ padding: "16px 24px 22px" }}>
                  <div style={{ flex: 1.2, display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
                    <div className="card">
                      <div className="card-head">LEAD_SCORE — WHY {A.score}</div>
                      <div style={{ padding: 13, fontSize: 12.5, lineHeight: 1.6, color: "var(--body)" }}>
                        {A.reasoning}{" "}
                        <span style={{ color: "var(--muted)" }}>
                          — {A.model} · {timeAgo(A.createdAt)}
                        </span>
                      </div>
                    </div>
                    <div className="card">
                      <div className="card-head">BUSINESS_PROFILE</div>
                      <div style={{ padding: 13, fontSize: 12.5, lineHeight: 1.6, color: "var(--body)" }}>
                        {A.businessProfile}
                      </div>
                    </div>
                  </div>
                  <div className="rail">
                    {railCard(
                      "SIGNALS",
                      <div className="mono" style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11, fontWeight: 500, color: "#a9b0ba" }}>
                        <div>
                          rating <span style={{ color: "var(--green)" }}>{L.rating ? `${L.rating} ★` : "n/a"}</span>
                        </div>
                        <div>
                          reviews <span style={{ color: "var(--green)" }}>{L.reviewCount ?? "n/a"}</span>
                        </div>
                        <div>
                          website <span style={{ color: "var(--amber)" }}>{L.websiteStatus}</span>
                        </div>
                        <div>
                          verified{" "}
                          <span style={{ color: L.verifiedNoWebsite ? "var(--green)" : "var(--sec)" }}>
                            {L.verifiedNoWebsite == null
                              ? "not checked"
                              : L.verifiedNoWebsite
                                ? "no_website ✓"
                                : "site found ✗"}
                          </span>
                        </div>
                        <div>
                          whatsapp{" "}
                          <span
                            style={{
                              color:
                                whatsappStatus(L).level === "yes" || whatsappStatus(L).level === "likely"
                                  ? "var(--green)"
                                  : whatsappStatus(L).level === "unlikely"
                                    ? "var(--amber)"
                                    : "var(--sec)",
                            }}
                          >
                            {whatsappStatus(L).label}
                          </span>
                        </div>
                      </div>,
                    )}
                    {railCard(
                      "BEST_CALL_WINDOW",
                      <div className="mono" style={{ fontSize: 12, fontWeight: 500, color: "var(--text)" }}>
                        {A.outreach.bestCallWindow}
                      </div>,
                    )}
                  </div>
                </div>
              ) : (
                <div style={{ padding: "16px 24px 22px", display: "flex", flexDirection: "column", gap: 14 }}>
                  <div className="card" style={{ padding: 20, textAlign: "center" }}>
                    <div className="mono" style={{ fontSize: 11, color: "var(--muted)", marginBottom: 14 }}>
                      not analyzed yet — run the AI brain on this lead
                    </div>
                    <div
                      className="btn-green-tint mono"
                      style={{ display: "inline-block", padding: "9px 22px", fontSize: 11.5 }}
                      onClick={analyzeAction}
                    >
                      {busy === "analyze" ? "ANALYZING…" : "▶ ANALYZE THIS LEAD"}
                    </div>
                  </div>
                </div>
              )}

            {/* SITE_PLAN */}
            {A && (
                <div className="cols" style={{ padding: "16px 24px 22px" }}>
                  <div style={{ flex: 1.2, display: "flex", flexDirection: "column", gap: 14, minWidth: 0 }}>
                    <div className="card">
                      <div className="card-head">CONTENT ANGLE</div>
                      <div style={{ padding: 13, fontSize: 12.5, lineHeight: 1.6, color: "var(--body)" }}>
                        {A.sitePlan.contentAngle}
                      </div>
                    </div>
                    <div className="card">
                      <div className="card-head">SELLING POINTS</div>
                      <div style={{ padding: 13, display: "flex", flexDirection: "column", gap: 8 }}>
                        {A.sitePlan.sellingPoints.map((p, i) => (
                          <div key={i} style={{ display: "flex", gap: 9, fontSize: 12.5, lineHeight: 1.5, color: "var(--body)" }}>
                            <span style={{ color: "var(--green)" }}>▸</span>
                            <span>{p}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                  <div className="rail">
                    {railCard(
                      "SUGGESTED PAGES",
                      <div className="mono" style={{ display: "flex", flexWrap: "wrap", gap: 5, fontSize: 10.5, fontWeight: 500 }}>
                        {A.sitePlan.suggestedPages.map((p) => (
                          <span key={p} className="chip in-panel on" style={{ cursor: "default" }}>
                            {p}
                          </span>
                        ))}
                      </div>,
                    )}
                    <div
                      className="btn-green mono"
                      style={{ padding: "10px 0", fontSize: 11.5 }}
                      onClick={() => copy("plan", planCopyText())}
                    >
                      {copied === "plan" ? "COPIED ✓" : "COPY PLAN FOR CLAUDE"}
                    </div>
                    <div className="mono" style={{ fontSize: 10, color: "var(--faint)", textAlign: "center", lineHeight: 1.5 }}>
                      paste into Claude to build their website
                    </div>
                  </div>
                </div>
            )}

            {/* LOG */}
            {/* OUTREACH */}
            {A && (
                <div className="cols" style={{ padding: "16px 24px 22px" }}>
                  <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 14 }}>
                    <div className="card">
                      <div className="card-head">PHONE CALL SCRIPT</div>
                      <div style={{ padding: 13, display: "flex", flexDirection: "column", gap: 8 }}>
                        {A.outreach.callScript.map((c, i) => (
                          <div key={i} style={{ display: "flex", gap: 9, fontSize: 12.5, lineHeight: 1.5, color: "var(--body)" }}>
                            <span className="mono" style={{ fontSize: 10, fontWeight: 600, color: "var(--muted)", flex: "none", paddingTop: 2 }}>
                              {String(i + 1).padStart(2, "0")}
                            </span>
                            <span>{c}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
            )}
            {/* DATA */}
            {(
              <div style={{ padding: "16px 24px 22px" }}>
                <div className="card" style={{ overflow: "hidden" }}>
                  <div style={{ display: "flex", padding: "9px 13px", borderBottom: "1px solid var(--border)", alignItems: "center" }}>
                    <span className="mono" style={{ fontSize: 9.5, fontWeight: 600, color: "var(--sec)" }}>RAW LEAD DATA</span>
                    <div style={{ flex: 1 }} />
                    {L.source === "google" && (
                      <span className="mono" style={{ fontSize: 9.5, fontWeight: 500, color: "var(--amber)" }}>
                        google maps · via pc scraper
                      </span>
                    )}
                  </div>
                  <div className="data-grid">
                    {dataPairs.map(([k, v]) => (
                      <div
                        key={k}
                        style={{ display: "flex", gap: 10, padding: "10px 13px", borderBottom: "1px solid var(--hairline)", fontSize: 12 }}
                      >
                        <span className="mono" style={{ fontSize: 10, fontWeight: 600, color: "var(--muted)", width: 120, flex: "none", paddingTop: 1 }}>
                          {k}
                        </span>
                        <span className="mono" style={{ color: "var(--body)", fontSize: 11.5, wordBreak: "break-word" }}>
                          {v}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

          </>
        )}
      </div>
      {toastNode}
    </div>
  );
}

export default function LeadsPage() {
  // localStorage exists only in the browser, so read it after mount and only
  // then render — the filters start from it instead of loading twice.
  const social = usePathname() === "/social";
  const [saved, setSaved] = useState<SavedView | null | undefined>(undefined);
  useEffect(() => {
    let v: SavedView | null = null;
    try {
      v = JSON.parse(localStorage.getItem(viewKey(social)) ?? "null");
    } catch {}
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSaved(v);
  }, [social]);
  if (saved === undefined) return <div style={{ flex: 1 }} />;
  return (
    <Suspense fallback={<div style={{ flex: 1 }} />}>
      <LeadsInner saved={saved} social={social} />
    </Suspense>
  );
}
