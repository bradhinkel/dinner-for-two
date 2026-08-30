// Discovery: Google Places (New) Text Search → new data/worklist.json rows.
// Grows the candidate pool beyond the original raw list (OpenTable has no public
// data API; Places is the sanctioned, renewable source). Each query returns up to
// ~60 places; results are filtered to operational Seattle rooms with a website,
// deduped against the worklist / menu files / built catalog, probed like liveness,
// and appended to the worklist fully classified — safe because `liveness` only
// rewrites rows it rebuilds from the raw list, and we never run it over these.
//
// Run:  npm run discover -- "Mexican restaurants Seattle" ...
//       npm run discover -- --sweep          (built-in Seattle thin-bucket query set)
//       npm run discover -- --eastside       (Kirkland/Bellevue/Redmond sweep)
//       flags: --city <name> (non-Seattle city for ad-hoc queries; sets the address
//              filter AND is stamped as the row's neighborhood so retrieval's
//              neighborhood filter serves "date night in Kirkland" briefs)
//              --dry (print, don't write)  --max <n> (cap per query, default 60)
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { config } from "../config.js";

// Each job carries the city its results must be in (address filter) — for
// non-Seattle cities that name is also stamped as the row's neighborhood.
interface QueryJob {
  query: string;
  city: string;
}

const SWEEP_QUERIES: QueryJob[] = [
  // Thin buckets first (cuisine/price gaps per CLAUDE.md), then breadth.
  "Mexican restaurants Seattle",
  "Chinese restaurants Seattle",
  "cheap date night restaurants Seattle",
  "steakhouse Seattle",
  "romantic dinner restaurants Ballard Seattle",
  "romantic dinner restaurants Capitol Hill Seattle",
  "romantic dinner restaurants Fremont Seattle",
  "romantic dinner restaurants West Seattle",
  "date night restaurants Columbia City Seattle",
  "wine bar dinner Seattle",
].map((query) => ({ query, city: "Seattle" }));

const EASTSIDE_QUERIES: QueryJob[] = ["Kirkland", "Bellevue", "Redmond"].flatMap((city) => [
  { query: `romantic dinner restaurants ${city} WA`, city },
  { query: `date night restaurants ${city} WA`, city },
  { query: `best dinner restaurants ${city} WA`, city },
  { query: `wine bar dinner ${city} WA`, city },
]);

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function norm(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}
function slugify(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

interface Candidate {
  name: string;
  url: string;
  cuisine: string;
  rating: number | null;
  price_level: number | null;
  address: string;
}

const FIELD_MASK = [
  "places.displayName",
  "places.websiteUri",
  "places.businessStatus",
  "places.priceLevel",
  "places.rating",
  "places.formattedAddress",
  "places.primaryTypeDisplayName",
  "nextPageToken",
].join(",");

const PRICE_MAP: Record<string, number> = {
  PRICE_LEVEL_INEXPENSIVE: 1,
  PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3,
  PRICE_LEVEL_VERY_EXPENSIVE: 4,
};

/** All pages of a Places Text Search (≤3 pages ≈ 60 results). */
async function searchPlaces(query: string, max: number): Promise<Candidate[]> {
  const out: Candidate[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 3 && out.length < max; page++) {
    // Places throws transient 500s ("Please retry") under paged/rapid queries —
    // retry with backoff before giving up on the page.
    let json: any;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": config.googlePlacesApiKey,
          "X-Goog-FieldMask": FIELD_MASK,
        },
        body: JSON.stringify({
          textQuery: query,
          maxResultCount: 20,
          languageCode: "en",
          ...(pageToken ? { pageToken } : {}),
        }),
      });
      if (res.ok) {
        json = await res.json();
        break;
      }
      const body = await res.text().catch(() => "");
      if ((res.status >= 500 || res.status === 429) && attempt < 3) {
        await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
        continue;
      }
      throw new Error(`Places API ${res.status}: ${body.slice(0, 200)}`);
    }
    for (const p of json?.places ?? []) {
      out.push({
        name: p.displayName?.text ?? "",
        url: p.websiteUri ?? "",
        cuisine: (p.primaryTypeDisplayName?.text ?? "").replace(/ Restaurant$/i, ""),
        rating: typeof p.rating === "number" ? p.rating : null,
        price_level: p.priceLevel ? PRICE_MAP[p.priceLevel] ?? null : null,
        address: p.formattedAddress ?? "",
      });
      // Skip closed rooms at the source — no point probing them.
      if (p.businessStatus && p.businessStatus !== "OPERATIONAL") out.pop();
    }
    pageToken = json?.nextPageToken;
    if (!pageToken) break;
  }
  return out.slice(0, max);
}

/** Liveness-style probe of a candidate's site (same states as scripts/liveness.mjs). */
async function probe(url: string): Promise<{ state: string; signal: string; http_status: number | null; final_url: string }> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "follow",
      signal: AbortSignal.timeout(12_000),
    });
    const status = res.status;
    const finalUrl = res.url || url;
    const offsite = hostOf(finalUrl) !== hostOf(url);
    if (status === 401) return { state: "private", signal: "http 401", http_status: status, final_url: finalUrl };
    if (status === 403 || status === 429)
      return { state: "blocked", signal: `http ${status} (bot wall, likely live)`, http_status: status, final_url: finalUrl };
    if (status === 404 || status === 410) return { state: "error", signal: `http ${status}`, http_status: status, final_url: finalUrl };
    if (status >= 500) return { state: "unreachable", signal: `http ${status}`, http_status: status, final_url: finalUrl };
    const text = (await res.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, " ");
    const textLen = text.replace(/\s+/g, " ").trim().length;
    if (textLen < 800) {
      if (offsite) return { state: "redirected", signal: `-> ${hostOf(finalUrl)}`, http_status: status, final_url: finalUrl };
      return { state: "live-js", signal: `sparse/SPA (${textLen} chars)`, http_status: status, final_url: finalUrl };
    }
    return {
      state: offsite ? "redirected" : "live",
      signal: offsite ? `-> ${hostOf(finalUrl)}` : "ok",
      http_status: status,
      final_url: finalUrl,
    };
  } catch (e: any) {
    return { state: "unreachable", signal: String(e?.code || e?.message || e).slice(0, 40), http_status: null, final_url: url };
  }
}

async function main(): Promise<void> {
  if (!config.googlePlacesApiKey) {
    console.error("GOOGLE_PLACES_API_KEY not set — discovery needs Places.");
    process.exit(1);
  }
  const args = process.argv.slice(2);
  const dry = args.includes("--dry");
  const maxIdx = args.indexOf("--max");
  const max = maxIdx >= 0 ? Number(args[maxIdx + 1]) || 60 : 60;
  const cityIdx = args.indexOf("--city");
  const argCity = cityIdx >= 0 ? args[cityIdx + 1] || "Seattle" : "Seattle";
  const flagValueIdxs = new Set([maxIdx + 1, cityIdx + 1].filter((i) => i > 0));
  let jobs: QueryJob[];
  if (args.includes("--sweep")) jobs = SWEEP_QUERIES;
  else if (args.includes("--eastside")) jobs = EASTSIDE_QUERIES;
  else
    jobs = args
      .filter((a, i) => !a.startsWith("--") && !flagValueIdxs.has(i))
      .map((query) => ({ query, city: argCity }));
  if (!jobs.length) {
    console.error(
      'Usage: discover "Mexican restaurants Seattle" ...   or   --sweep | --eastside   [--city <name>] [--dry] [--max n]'
    );
    process.exit(1);
  }

  const worklist: any[] = JSON.parse(readFileSync("data/worklist.json", "utf8"));
  const seenNames = new Set(worklist.map((r) => norm(r.name)));
  const seenHosts = new Set(worklist.map((r) => hostOf(r.url)).filter(Boolean));
  for (const f of readdirSync("menu").filter((f) => f.endsWith(".json"))) seenNames.add(norm(f.replace(/\.json$/, "")));
  if (existsSync("data/restaurants.json")) {
    for (const r of JSON.parse(readFileSync("data/restaurants.json", "utf8"))) seenNames.add(norm(r.name ?? r.id ?? ""));
  }

  // Gather + dedupe across queries before probing (queries overlap heavily).
  const fresh = new Map<string, Candidate & { city: string }>();
  for (const { query, city } of jobs) {
    // One failing query must not abort the sweep.
    let results: Candidate[];
    try {
      results = await searchPlaces(query, max);
    } catch (e: any) {
      console.error(`  "${query}" → FAILED (${String(e?.message || e).slice(0, 120)})`);
      continue;
    }
    const cityRe = new RegExp(`${city}, WA`, "i");
    let kept = 0;
    for (const c of results) {
      if (!c.name || !c.url) continue; // no website → nothing to ingest
      if (!cityRe.test(c.address)) continue; // keep results in the queried city
      const key = norm(c.name);
      if (seenNames.has(key) || seenNames.has(norm(slugify(c.name))) || fresh.has(key)) continue;
      if (seenHosts.has(hostOf(c.url))) continue; // same site under another row (multi-location)
      fresh.set(key, { ...c, city });
      kept++;
    }
    console.error(`  "${query}" → ${results.length} places, ${kept} new`);
  }

  console.error(`Probing ${fresh.size} new candidate site(s)...`);
  const rows: any[] = [];
  for (const c of fresh.values()) {
    const p = await probe(c.url);
    rows.push({
      name: c.name,
      url: c.url,
      cuisine: c.cuisine || "",
      // Non-Seattle rooms carry their city as neighborhood: it flows into the menu
      // file and catalog, so retrieval's neighborhood filter serves "in Kirkland"
      // briefs and enrich's Places query disambiguates to the right location.
      neighborhood: c.city === "Seattle" ? "" : c.city,
      city: c.city,
      tags: ["discovered", c.rating != null ? `rating:${c.rating}` : "", c.price_level != null ? `price:${c.price_level}` : ""]
        .filter(Boolean)
        .join(";"),
      vibe_notes: "",
      already_in_catalog: false,
      http_status: p.http_status,
      final_url: p.final_url,
      state: p.state,
      signal: p.signal,
      source: "places-discover",
    });
    console.error(`  • ${c.name} [${c.cuisine}${c.price_level ? ` $${c.price_level}` : ""}] → ${p.state} (${p.signal})`);
  }

  const tally: Record<string, number> = {};
  for (const r of rows) tally[r.state] = (tally[r.state] || 0) + 1;
  console.error(`New rows by state: ${JSON.stringify(tally)}`);

  if (dry) {
    console.error("--dry: not writing.");
    return;
  }
  writeFileSync("data/worklist.json", JSON.stringify([...worklist, ...rows], null, 2) + "\n");
  console.error(`Appended ${rows.length} row(s) → data/worklist.json (${worklist.length + rows.length} total).`);
  console.error(`Next: npm run ingest -- "Name" ... over the live ones, then enrich + rebuild.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
