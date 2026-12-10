// Deterministic match scoring. Gemini supplies *inputs* (visual similarity, feature agreement,
// contradictions); the final number is always computed here.

export interface Weights { visual: number; brand: number; features: number; location: number; time: number }
export const DEFAULT_WEIGHTS: Weights = { visual: 0.30, brand: 0.25, features: 0.20, location: 0.20, time: 0.05 };

export function getWeights(): Weights {
  try {
    const raw = Deno.env.get("SCORE_WEIGHTS");
    if (raw) {
      const w = { ...DEFAULT_WEIGHTS, ...JSON.parse(raw) };
      if (Object.values(w).every((v) => typeof v === "number" && v >= 0)) return w;
    }
  } catch { /* fall back */ }
  return DEFAULT_WEIGHTS;
}

export interface Side {
  brand?: string | null; model?: string | null; colour?: string | null;
  description?: string | null; features?: string | null;
  lat: number; lon: number; date: string; time?: string | null;
}
export interface AiInput { visual: number | null; feature: number | null; contradictions: string[]; shared: string[] }

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371, rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1), dLon = rad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export const norm = (s?: string | null) =>
  (s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

const STOP = new Set(("a an the and or of on in at with without it its is to for from this that has have had very " +
  "small large medium item one two some there my your their near").split(" "));
export const tokens = (s?: string | null) => new Set(norm(s).split(" ").filter((t) => t.length > 2 && !STOP.has(t)));

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0; a.forEach((t) => { if (b.has(t)) inter++; });
  return inter / (a.size + b.size - inter);
}

const COLOUR_ALIASES: Record<string, string> = {
  gray: "grey", silver: "grey", charcoal: "grey", navy: "blue", teal: "blue", maroon: "red", burgundy: "red",
  tan: "brown", beige: "brown", cream: "white", gold: "yellow", violet: "purple", lavender: "purple",
};
const colourSet = (s?: string | null) => new Set([...tokens(s)].map((t) => COLOUR_ALIASES[t] ?? t));

export function brandScore(l: Side, f: Side) {
  const lb = norm(l.brand), fb = norm(f.brand);
  let brandPart = 0.4, mismatch = false, matched = false;       // 0.4 = unknown on at least one side
  if (lb && fb) {
    if (lb === fb || lb.includes(fb) || fb.includes(lb)) { brandPart = 1; matched = true; }
    else { brandPart = 0; mismatch = true; }
  }
  const lm = norm(l.model), fm = norm(f.model);
  let score = brandPart, modelMatched = false;
  if (lm && fm) {
    modelMatched = lm === fm || lm.includes(fm) || fm.includes(lm);
    score = 0.7 * brandPart + 0.3 * (modelMatched ? 1 : 0.2);
  }
  return { score, mismatch, matched, modelMatched };
}

export function colourScore(l: Side, f: Side) {
  const a = colourSet(l.colour), b = colourSet(f.colour);
  if (!a.size || !b.size) return { score: 0.4, mismatch: false, matched: false };
  const overlap = [...a].some((t) => b.has(t));
  return { score: overlap ? 1 : 0, mismatch: !overlap, matched: overlap };
}

export const LOCATION_SCALE_KM = () => Number(Deno.env.get("LOCATION_SCALE_KM") ?? 3);
export const locationScore = (km: number) => Math.exp(-km / LOCATION_SCALE_KM());

export function toDate(date: string, time?: string | null): Date {
  return new Date(`${date}T${time && time.length >= 4 ? time.slice(0, 5) : "12:00"}:00Z`);
}

export function timeScore(l: Side, f: Side) {
  const lostAt = toDate(l.date, l.time), foundAt = toDate(f.date, f.time);
  const days = (foundAt.getTime() - lostAt.getTime()) / 864e5;
  if (days < -1) return { score: 0.1, impossible: true, days };      // found well before it was lost
  return { score: Math.exp(-Math.max(0, days) / 7), impossible: false, days };
}

export function distanceBand(km: number): string {
  if (km < 0.25) return "Very close to where you reported";
  if (km < 1) return "Within about 1 km";
  if (km < 3) return "Within a few kilometres";
  if (km < 10) return "In the same part of town";
  return "Some distance away";
}

export function classify(score: number): "strong" | "possible" | "weak" | null {
  if (score >= 80) return "strong";
  if (score >= 60) return "possible";
  if (score >= 40) return "weak";
  return null;
}

export function scorePair(lost: Side, found: Side, ai?: AiInput | null, w: Weights = getWeights()) {
  const km = haversineKm(lost.lat, lost.lon, found.lat, found.lon);
  const b = brandScore(lost, found);
  const c = colourScore(lost, found);
  const t = timeScore(lost, found);

  const textual = jaccard(tokens(`${lost.description} ${lost.features}`), tokens(`${found.description} ${found.features}`));
  const featBase = ai?.feature != null ? 0.65 * (ai.feature / 100) + 0.35 * textual : textual;
  const features = 0.6 * featBase + 0.4 * c.score;
  const visual = ai?.visual != null ? ai.visual / 100 : null;
  const loc = locationScore(km);

  // Weighted mean over the components that are actually available (visual may be missing).
  const parts: [number, number | null][] = [
    [w.visual, visual], [w.brand, b.score], [w.features, features], [w.location, loc], [w.time, t.score],
  ];
  let num = 0, den = 0;
  for (const [wt, v] of parts) if (v != null) { num += wt * v; den += wt; }
  const weighted = den > 0 ? (num / den) * 100 : 0;

  // Contradiction penalties
  const contradictions: string[] = [];
  let penalties = 0;
  if (b.mismatch) { penalties += 25; contradictions.push("brand differs"); }
  if (c.mismatch) { penalties += 15; contradictions.push("colour differs"); }
  if (t.impossible) { penalties += 15; contradictions.push("found before it was lost"); }
  for (const x of (ai?.contradictions ?? []).slice(0, 2)) { penalties += 10; contradictions.push(String(x).slice(0, 80)); }

  const final = Math.max(0, Math.min(100, weighted - penalties));

  const reasons: string[] = ["Similar product category"];
  if (b.matched) reasons.push(b.modelMatched ? "Matching brand and model" : "Matching brand");
  if (c.matched) reasons.push("Similar colour");
  if (km < 1) reasons.push("Found close to where it was lost");
  else if (km < 5) reasons.push("Found in the same area");
  if (!t.impossible && t.days <= 3) reasons.push("Reported around the same time");
  for (const s of ai?.shared ?? []) reasons.push(String(s).slice(0, 80));

  const attrDen = w.brand + w.features;
  return {
    final: Math.round(final * 100) / 100,
    visual: visual == null ? null : Math.round(visual * 10000) / 100,
    attribute: Math.round(((w.brand * b.score + w.features * features) / (attrDen || 1)) * 10000) / 100,
    location: Math.round(loc * 10000) / 100,
    time: Math.round(t.score * 10000) / 100,
    penalties, contradictions, reasons: reasons.slice(0, 6),
    distanceKm: km, classification: classify(final),
  };
}
