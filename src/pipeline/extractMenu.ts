// Stage 3 extraction — structure raw menu text (rendered HTML or PDF) into the
// menu/*.json schema via one Claude call. The single vision/text extraction service
// from Restaurant_Finder_Process.md §3; same schema as menu/EXTRACTION_SPEC.md.
import { config } from "../config.js";
import { guardedCreate, textOf, parseJsonLoose } from "../llm/anthropic.js";
import type { MenuFile, MenuDish, MenuBeverage } from "../types.js";
import type { VisionSource } from "./fetchMenu.js";

export interface ExtractMeta {
  name: string;
  neighborhood: string | null;
  cuisine: string | null;
  source_url: string;
  extraction_method: string; // "pdf" | "html (rendered)"
}

const SYSTEM = `You convert a restaurant's raw menu text into STRICT JSON. The text may be messy (PDF column bleed, rendered-page noise) — reconstruct dishes and prices sensibly but NEVER invent items or prices.

Return ONLY this JSON object:
{
  "venue_format": "full-menu|share-plate|tasting-only|counter|activity",
  "menu_completeness": "full|partial|experience-only",
  "menu_volatility": "static|seasonal|daily|unknown",
  "notes": "1-2 sentences: what was captured, any ambiguity (e.g. column bleed), bottle list skipped, etc.",
  "dishes": [ { "course_type":"appetizer|salad|entree|dessert|side|plate","name":string,"description":string,"price_cents":int|null,"price_note":string|null,"dietary_tags":["VEG"|"VEGAN"|"GF"],"key_ingredients":[],"weight_score":null,"richness_score":null } ],
  "beverages": [ { "type":"wine|beer|cocktail|sake|na","name":string,"style":string,"glass_cents":int|null,"bottle_cents":int|null,"region":string|null,"vintage":string|null,"flavor_tags":[] } ]
}
Rules: prices in integer cents ($28 -> 2800, $28.50 -> 2850); market/no price -> price_cents null with a price_note. dietary_tags only when the menu explicitly marks VEG/V, VEGAN/VG, GF. Map pizzas/pastas/large plates to entree; tapas/izakaya/small-plates venues -> venue_format share-plate with course_type "plate". A fixed tasting/omakase with no à la carte -> venue_format tasting-only/counter, menu_completeness experience-only, dishes []. If the text has no usable dish data, set menu_completeness experience-only and dishes []. Capture cocktails + by-the-glass wine; you may skip a long bottle list (note it).`;

function coerceDish(d: any): MenuDish | null {
  if (!d || typeof d.name !== "string" || !d.name.trim()) return null;
  const COURSE = ["appetizer", "salad", "entree", "dessert", "side", "plate"];
  const ct = COURSE.includes(d.course_type) ? d.course_type : "entree";
  const pc = Number(d.price_cents);
  const diet = Array.isArray(d.dietary_tags)
    ? d.dietary_tags.filter((t: any) => ["VEG", "VEGAN", "GF"].includes(t))
    : [];
  return {
    course_type: ct,
    name: d.name.trim(),
    description: typeof d.description === "string" ? d.description : "",
    price_cents: Number.isFinite(pc) && pc > 0 ? Math.round(pc) : null,
    price_note: typeof d.price_note === "string" ? d.price_note : null,
    dietary_tags: diet,
    key_ingredients: [],
    weight_score: null,
    richness_score: null,
  };
}

function coerceBev(b: any): MenuBeverage | null {
  if (!b || typeof b.name !== "string" || !b.name.trim()) return null;
  const TYPES = ["wine", "beer", "cocktail", "sake", "na"];
  const gc = Number(b.glass_cents);
  const bc = Number(b.bottle_cents);
  return {
    type: TYPES.includes(b.type) ? b.type : "cocktail",
    name: b.name.trim(),
    style: typeof b.style === "string" ? b.style : "",
    glass_cents: Number.isFinite(gc) && gc > 0 ? Math.round(gc) : null,
    bottle_cents: Number.isFinite(bc) && bc > 0 ? Math.round(bc) : null,
    region: typeof b.region === "string" ? b.region : null,
    vintage: typeof b.vintage === "string" ? b.vintage : null,
    flavor_tags: [],
  };
}

// Structure the parsed-JSON LLM response into a MenuFile (shared by the text and
// vision extraction paths).
function buildMenuFile(r: any, meta: ExtractMeta): MenuFile {
  const dishes = (Array.isArray(r?.dishes) ? r.dishes : []).map(coerceDish).filter(Boolean) as MenuDish[];
  const beverages = (Array.isArray(r?.beverages) ? r.beverages : []).map(coerceBev).filter(Boolean) as MenuBeverage[];
  const VENUE = ["full-menu", "share-plate", "tasting-only", "counter", "activity"];
  const COMPLETE = ["full", "partial", "experience-only"];
  return {
    restaurant: meta.name,
    neighborhood: meta.neighborhood ?? "",
    cuisine: meta.cuisine ?? "",
    venue_format: VENUE.includes(r?.venue_format) ? r.venue_format : "full-menu",
    menu_completeness: COMPLETE.includes(r?.menu_completeness)
      ? r.menu_completeness
      : dishes.length > 0
        ? "full"
        : "experience-only",
    source_url: meta.source_url,
    captured_at: "2026-06-20",
    menu_status: dishes.length > 0 ? "complete" : "none-accessible",
    menu_volatility: typeof r?.menu_volatility === "string" ? r.menu_volatility : "unknown",
    extraction_method: meta.extraction_method,
    notes: typeof r?.notes === "string" ? r.notes : "Auto-extracted via headless render / PDF pipeline.",
    dishes,
    beverages,
  };
}

export async function extractMenu(rawText: string, meta: ExtractMeta): Promise<MenuFile> {
  // A large à la carte menu can overflow the JSON output; 8000 tokens truncated
  // mid-object on big rooms (e.g. Barking Dog), and 16000 still truncated the
  // biggest sushi menus (Momiji, Sushi Zen) — and Tamarind Tree needed 32000.
  const msg = await guardedCreate({
    model: config.composeModel,
    max_tokens: 32000,
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: `RESTAURANT: ${meta.name} — ${meta.cuisine ?? ""}, ${meta.neighborhood ?? ""}, Seattle.\n\nRAW MENU TEXT:\n${rawText.slice(0, 24000)}`,
      },
    ],
  });
  if (msg.stop_reason === "max_tokens") {
    throw new Error("extraction truncated (hit max_tokens) — menu too large for one pass");
  }
  const r = parseJsonLoose<any>(textOf(msg));
  return buildMenuFile(r, meta);
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// Identify an image by its magic bytes. Content-type headers lie (CDNs serve webp
// labeled image/jpeg, or octet-stream) and Anthropic validates the actual bytes, so
// the sniffed type is authoritative. Null = unknown or unsupported (avif/heic/svg/
// an HTML error page) — attaching those 400s the whole request.
function sniffImageType(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.toString("ascii", 0, 4) === "GIF8") return "image/gif";
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  return null;
}

// Download an image to a base64 block. URL-source images are fetched by Anthropic's
// server, which 400s on hosts with hotlink protection / odd headers (e.g. some CDNs);
// fetching the bytes ourselves (with a browser UA) is host-independent. Returns
// "skip" when the image must not be attached at all — unsupported format, or a host
// that refuses even our browser-UA fetch (Anthropic's fetch fares no better, and a
// URL fallback 400s the WHOLE request, killing sibling images). Returns null only
// for oversize (>4.5MB encoded — under the 5MB/image cap), where a URL source may
// still work because Anthropic fetches and budgets the bytes itself.
async function imageBlockFromUrl(url: string): Promise<any | "skip" | null> {
  try {
    const res = await fetch(url, { headers: { "User-Agent": UA, Referer: new URL(url).origin }, redirect: "follow" });
    if (!res.ok) return "skip";
    const buf = Buffer.from(await res.arrayBuffer());
    const media_type = sniffImageType(buf);
    if (!media_type) return "skip";
    const data = buf.toString("base64");
    if (data.length > 4_500_000) return null;
    return { type: "image", source: { type: "base64", media_type, data } };
  } catch {
    return "skip";
  }
}

// Vision OCR path — for menus published as images or scanned (no-text-layer) PDFs,
// where the text pipeline captured nothing usable. Sonnet reads the attached
// image(s)/PDF directly (Sonnet 4.6 OCRs both natively). Same schema as the text path.
export async function extractMenuFromVision(sources: VisionSource[], meta: ExtractMeta): Promise<MenuFile> {
  // Cap attachments to bound tokens/cost; biggest images come first from fetchMenu.
  const content: any[] = [];
  for (const s of sources.slice(0, 5)) {
    if (s.kind === "pdf_doc" && s.data) {
      content.push({
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: s.data },
      });
    } else if (s.kind === "image_url" && s.url) {
      // Prefer fetching the bytes ourselves (host-independent); fall back to URL source.
      const block = await imageBlockFromUrl(s.url);
      if (block === "skip") continue;
      content.push(block ?? { type: "image", source: { type: "url", url: s.url } });
    }
  }
  if (!content.length) throw new Error("no usable vision sources");
  content.push({
    type: "text",
    text: `RESTAURANT: ${meta.name} — ${meta.cuisine ?? ""}, ${meta.neighborhood ?? ""}, Seattle.\n\nThe menu is in the attached image(s)/PDF — transcribe it into the JSON schema. If an attachment is not actually a menu (a logo, a photo, a hours/contact graphic), ignore it.`,
  });

  const msg = await guardedCreate({
    model: config.composeModel,
    max_tokens: 32000,
    system: SYSTEM,
    messages: [{ role: "user", content }],
  });
  if (msg.stop_reason === "max_tokens") {
    throw new Error("vision extraction truncated (hit max_tokens) — menu too large for one pass");
  }
  const r = parseJsonLoose<any>(textOf(msg));
  const menu = buildMenuFile(r, meta);
  menu.extraction_method = sources[0]?.kind === "pdf_doc" ? "pdf (vision OCR)" : "image (vision OCR)";
  return menu;
}
