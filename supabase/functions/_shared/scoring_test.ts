// Run: deno test supabase/functions/_shared/scoring_test.ts
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { classify, haversineKm, scorePair, Side } from "./scoring.ts";

const base: Side = { brand: "Sony", model: "WH-1000XM4", colour: "black", description: "wireless headphones", features: "scratch on left cup",
  lat: 12.9716, lon: 77.5946, date: "2026-03-01", time: "10:00" };

Deno.test("haversine: ~111km per degree of latitude", () => {
  assert(Math.abs(haversineKm(0, 0, 1, 0) - 111.19) < 0.5);
});
Deno.test("identical item nearby scores as strong", () => {
  const r = scorePair(base, { ...base, date: "2026-03-01", time: "14:00" }, { visual: 90, feature: 90, contradictions: [], shared: [] });
  assert(r.final >= 80, `got ${r.final}`);
  assertEquals(r.classification, "strong");
});
Deno.test("brand mismatch is penalised", () => {
  const same = scorePair(base, base, null).final;
  const diff = scorePair(base, { ...base, brand: "Bose", model: null }, null);
  assert(diff.final < same - 20);
  assert(diff.contradictions.includes("brand differs"));
});
Deno.test("far away items drop below the display threshold", () => {
  const r = scorePair(base, { ...base, lat: 13.5, brand: null, colour: "red" }, null);
  assertEquals(classify(r.final), null);
});
Deno.test("found before lost is a contradiction", () => {
  const r = scorePair(base, { ...base, date: "2026-02-10" }, null);
  assert(r.contradictions.includes("found before it was lost"));
});
Deno.test("classification bands", () => {
  assertEquals([classify(85), classify(65), classify(45), classify(39)], ["strong", "possible", "weak", null]);
});
