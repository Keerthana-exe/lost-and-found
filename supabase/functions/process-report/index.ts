// POST { type: "lost"|"found", id }
// The report is already saved. This function: filters candidates in SQL, scores them in code,
// asks Gemini (one batched call) for visual/semantic comparison, stores ranked matches, sends emails.
import {
  ACTIVE, admin, AiUnavailable, analysePhotos, appLink, CATEGORIES, callGemini, downloadImage, env, envNum, handle, HttpError, isUuid,
  limit, refreshReportStatus, releaseAiReservation, requireUser, reserveAi, sendNotification, STATUS_LABELS,
} from "../_shared/common.ts";
import {
  foundReportConfirmationTemplate, lostReportConfirmationTemplate, potentialMatchFinderTemplate, potentialMatchLostOwnerTemplate,
} from "../_shared/emails.ts";
import { AiInput, distanceBand, scorePair, Side } from "../_shared/scoring.ts";

const CONFIDENCE_LABELS: Record<string, string> = {
  strong: "Strong match",
  possible: "Possible match",
  weak: "Weak match",
};

const COMPARE_SYSTEM = `You compare a SUBJECT lost-and-found report against CANDIDATE reports of the opposite kind.
For each candidate return how plausible it is that both describe the same physical object.
Rules:
- visual_similarity: 0-100 based ONLY on the supplied photos; null if either side has no photo.
- feature_agreement: 0-100 from descriptions, colour, material and distinctive features.
- contradictions: short phrases for clear incompatibilities (e.g. "different material"). Do not list missing information.
- shared: up to 3 short, generic phrases. Only mention a characteristic if the LOST report itself states it AND the found item is consistent with it. Never mention anything that only the found report states.
- explanation: one plain sentence (max 160 chars). Never mention serial numbers, hidden marks, private details, exact places or people.
- Do not invent facts. Do not output an overall score.
Return ONLY JSON: {"comparisons":[{"candidate_id":string,"visual_similarity":number|null,"feature_agreement":number,"contradictions":string[],"shared":string[],"explanation":string}]}`;

function fingerprint(r: any): string {
  const s = [r.item_name, r.brand, r.model, r.colour, r.description, r.distinctive_features, (r.reference_images ?? r.private_images ?? []).join(",")].join("|");
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
const clamp = (n: unknown) => (typeof n === "number" && isFinite(n) ? Math.max(0, Math.min(100, n)) : null);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

function side(r: any, type: "lost" | "found"): Side {
  return {
    brand: r.brand, model: r.model, colour: r.colour, description: r.description, features: r.distinctive_features,
    lat: r.latitude, lon: r.longitude, date: type === "lost" ? r.date_lost : r.date_found, time: type === "lost" ? r.time_lost : r.time_found,
  };
}
function summary(r: any, km: number) {
  return {
    category: r.category, category_label: CATEGORIES[r.category] ?? "Item", colour: r.colour ?? null, brand: r.brand ?? null,
    title: `${r.colour ? cap(r.colour) + " " : ""}${(CATEGORIES[r.category] ?? "item").toLowerCase()}`, distance_band: distanceBand(km),
  };
}

handle(async (req) => {
  const user = await requireUser(req);
  const { type, id } = await req.json().catch(() => ({}));
  if (!["lost", "found"].includes(type) || !isUuid(id)) throw new HttpError(400, "bad_request", "Invalid request.");
  const adm = admin();
  const table = type === "lost" ? "lost_reports" : "found_reports";
  const otherType = type === "lost" ? "found" : "lost";
  const otherTable = type === "lost" ? "found_reports" : "lost_reports";

  const { data: report, error: reportErr } = await adm.from(table).select("*").eq("id", id).maybeSingle();
  if (reportErr) throw new HttpError(500, "db_error", `DB error: ${reportErr.message}`);
  if (!report) throw new HttpError(404, "not_found", `Report ${type}/${id} not found.`);
  if (report.user_id !== user.id) throw new HttpError(403, "forbidden", "Report belongs to a different account.");
  if (["recovered", "closed"].includes(report.status)) return { state: "done", total: 0, new_matches: 0, ai_status: report.ai_status };
  if (report.status === "analysing" && report.last_processed_at && Date.now() - new Date(report.last_processed_at).getTime() < 45_000)
    return { state: "in_progress" };
  await limit(adm, user.id, "process-report", 20);
  await adm.from(table).update({ status: "analysing", last_processed_at: new Date().toISOString() }).eq("id", id);

  let aiError: string | null = null;
  const emails: Record<string, string> = {};

  // 1. Submission email (once per report, idempotent)
  const reportUrl = appLink(`/report/${type}/${id}`);
  const categoryLabel = CATEGORIES[report.category] ?? "Item";
  const statusLabel = STATUS_LABELS[report.status] ?? "Submitted";
  const confirmEmail = type === "lost"
    ? lostReportConfirmationTemplate({
      reportCode: report.report_code,
      categoryLabel,
      submittedAt: report.created_at,
      statusLabel,
      reportUrl,
    })
    : foundReportConfirmationTemplate({
      reportCode: report.report_code,
      categoryLabel,
      submittedAt: report.created_at,
      statusLabel,
      reportUrl,
    });
  emails.submitted = await sendNotification(adm, {
    userId: user.id,
    type: "report_submitted",
    email: confirmEmail,
    relatedId: id,
    idempotencyKey: `report_submitted:${type}:${id}`,
  });

  // 2. Found reports: retry photo analysis if it failed at upload time
  if (type === "found" && !report.ai_analysis && report.private_images?.length) {
    try {
      const { analysis } = await analysePhotos(adm, user.id, "found-photos", report.private_images);
      report.ai_analysis = analysis;
      await adm.from(table).update({ ai_analysis: analysis }).eq("id", id);
    } catch (e) { if (e instanceof AiUnavailable) aiError = e.code; else if (!(e instanceof HttpError)) console.error(e); }
  }

  // 3. Candidate filtering (cheap SQL: category, bounding box, date window, status)
  const maxKm = envNum("MAX_DISTANCE_KM", 25);
  const dLat = maxKm / 111, dLon = maxKm / (111 * Math.max(0.2, Math.cos((report.latitude * Math.PI) / 180)));
  const myDate = new Date(type === "lost" ? report.date_lost : report.date_found);
  const day = (n: number) => new Date(myDate.getTime() + n * 864e5).toISOString().slice(0, 10);
  const otherDateCol = type === "lost" ? "date_found" : "date_lost";
  let q = adm.from(otherTable).select("*").in("status", ACTIVE).neq("user_id", user.id)
    .gte("latitude", report.latitude - dLat).lte("latitude", report.latitude + dLat)
    .gte("longitude", report.longitude - dLon).lte("longitude", report.longitude + dLon);
  q = type === "lost" ? q.gte(otherDateCol, day(-1)).lte(otherDateCol, day(60)) : q.gte(otherDateCol, day(-60)).lte(otherDateCol, day(1));
  if (report.category !== "other") q = q.in("category", [report.category, "other"]);
  const { data: cands } = await q.order("created_at", { ascending: false }).limit(envNum("CANDIDATE_LIMIT", 30));

  const lostSide = (r: any, t: "lost" | "found") => side(r, t);
  const scored = (cands ?? []).map((c) => {
    const l = type === "lost" ? lostSide(report, "lost") : lostSide(c, "lost");
    const f = type === "found" ? lostSide(report, "found") : lostSide(c, "found");
    return { c, l, f, pre: scorePair(l, f, null) };
  }).sort((a, b) => b.pre.final - a.pre.final);

  // 4. Gemini comparison for the best few candidates only (cached per pair)
  const top = scored.filter((s) => s.pre.final >= 20).slice(0, envNum("GEMINI_COMPARE_LIMIT", 4));
  const ai = new Map<string, AiInput>();
  const cacheKey = (c: any) => {
    const lostId = type === "lost" ? id : c.id, foundId = type === "found" ? id : c.id;
    // Key on report *content* (not updated_at, which changes with every status update) so retries hit the cache.
    const stamp = fingerprint(report) + ":" + fingerprint(c);
    return `cmp:${lostId}:${foundId}:${stamp}`;
  };
  for (const s of top) {
    const { data: hit } = await adm.from("ai_cache").select("result").eq("key", cacheKey(s.c)).maybeSingle();
    if (hit) ai.set(s.c.id, hit.result as AiInput);
  }
  const todo = top.filter((s) => !ai.has(s.c.id));
  if (todo.length && !aiError) {
    let resId: number | null = null;
    try {
      resId = await reserveAi(adm, user.id);
      const results = await compare(adm, type, report, todo.map((t) => t.c));
      for (const t of todo) {
        const r = results.get(t.c.id);
        if (!r) continue;
        ai.set(t.c.id, r);
        await adm.from("ai_cache").upsert({ key: cacheKey(t.c), kind: "compare", result: r });
      }
    } catch (e) {
      await releaseAiReservation(adm, resId);
      if (e instanceof AiUnavailable) aiError = e.code; else { console.error(e); aiError = "ai_failed"; }
    }
  }

  // 5. Score (backend logic), keep >= 40, persist
  const { data: existing } = await adm.from("matches").select("id,lost_report_id,found_report_id,status")
    .eq(type === "lost" ? "lost_report_id" : "found_report_id", id);
  const existingByOther = new Map((existing ?? []).map((m) => [type === "lost" ? m.found_report_id : m.lost_report_id, m]));
  const notifyOwners = new Set<string>();
  const createdMatches: Array<{ matchId: string; lostRow: any; foundRow: any; classification: string }> = [];
  let newMatches = 0;

  for (const s of scored) {
    const aiInput = ai.get(s.c.id) ?? null;
    const res = scorePair(s.l, s.f, aiInput);
    if (res.classification === null) continue;
    const lostRow = type === "lost" ? report : s.c, foundRow = type === "found" ? report : s.c;
    const row = {
      lost_report_id: lostRow.id, found_report_id: foundRow.id,
      visual_score: res.visual, attribute_score: res.attribute, location_score: res.location, time_score: res.time,
      penalties: res.penalties, final_score: res.final, classification: res.classification,
      ai_explanation: (aiInput as any)?.explanation ?? null, reasons: res.reasons,
      lost_summary: summary(lostRow, res.distanceKm), found_summary: summary(foundRow, res.distanceKm),
      ai_pending: !aiInput, updated_at: new Date().toISOString(),
    };
    if (existingByOther.has(s.c.id)) {
      await adm.from("matches").update(row).eq("id", existingByOther.get(s.c.id)!.id);
    } else {
      const { data: inserted, error } = await adm.from("matches").insert(row).select("id").single();
      if (!error && inserted?.id) {
        newMatches++;
        notifyOwners.add(s.c.user_id);
        createdMatches.push({ matchId: inserted.id, lostRow, foundRow, classification: res.classification });
      }
    }
  }

  // 6. Statuses, AI state, notifications
  const aiNeeded = top.length > 0 || (type === "found" && !report.ai_analysis && report.private_images?.length);
  const aiStatus = aiError ? "failed" : "done";
  await adm.from(table).update({ ai_status: aiNeeded || aiError ? aiStatus : "done", last_processed_at: new Date().toISOString() }).eq("id", id);
  await refreshReportStatus(adm, type, id);
  for (const m of scored) if (notifyOwners.has(m.c.user_id)) await refreshReportStatus(adm, otherType as "lost" | "found", m.c.id);

  for (const cm of createdMatches) {
    const matchUrl = appLink(`/match/${cm.matchId}`);
    const confLabel = CONFIDENCE_LABELS[cm.classification] ?? "Potential match";
    const lostStatus = await sendNotification(adm, {
      userId: cm.lostRow.user_id,
      type: "potential_match_lost",
      relatedId: cm.matchId,
      idempotencyKey: `potential_match_lost:${cm.matchId}:${cm.lostRow.user_id}`,
      email: potentialMatchLostOwnerTemplate({
        reportCode: cm.lostRow.report_code,
        categoryLabel: CATEGORIES[cm.lostRow.category] ?? "Item",
        confidenceLabel: confLabel,
        matchUrl,
      }),
    });
    const foundStatus = await sendNotification(adm, {
      userId: cm.foundRow.user_id,
      type: "potential_match_found",
      relatedId: cm.matchId,
      idempotencyKey: `potential_match_found:${cm.matchId}:${cm.foundRow.user_id}`,
      email: potentialMatchFinderTemplate({
        reportCode: cm.foundRow.report_code,
        categoryLabel: CATEGORIES[cm.foundRow.category] ?? "Item",
        confidenceLabel: confLabel,
        matchUrl,
      }),
    });
    if (type === "lost") emails.match = lostStatus;
    else emails.match = foundStatus;
  }

  const { count: total } = await adm.from("matches").select("id", { count: "exact", head: true })
    .eq(type === "lost" ? "lost_report_id" : "found_report_id", id).neq("status", "dismissed");
  return { state: "done", total: total ?? 0, new_matches: newMatches, ai_status: aiNeeded || aiError ? aiStatus : "done", ai_error: aiError, emails };
});

async function compare(adm: any, type: "lost" | "found", subject: any, cands: any[]) {
  const bucket = type === "lost" ? "lost-evidence" : "found-photos";
  const otherBucket = type === "lost" ? "found-photos" : "lost-evidence";
  const imgOf = (r: any, t: "lost" | "found") => (t === "lost" ? r.reference_images : r.private_images)?.find((p: string) => !p.endsWith(".pdf"));
  const brief = (r: any) => ({
    category: r.category, item_name: r.item_name, brand: r.brand, model: r.model, colour: r.colour,
    description: r.description, distinctive_features: r.distinctive_features,
  });
  const parts: unknown[] = [{ text: `SUBJECT (${type} report): ${JSON.stringify(brief(subject))}` }];
  const sp = imgOf(subject, type);
  if (sp) { const im = await downloadImage(adm, bucket, sp); if (im) parts.push({ text: "Subject photo:" }, { inlineData: { mimeType: im.mime, data: im.b64 } }); }
  const otherType = type === "lost" ? "found" : "lost";
  for (const c of cands) {
    parts.push({ text: `CANDIDATE ${c.id} (${otherType} report): ${JSON.stringify(brief(c))}` });
    const p = imgOf(c, otherType);
    if (p) { const im = await downloadImage(adm, otherBucket, p); if (im) parts.push({ text: `Photo of candidate ${c.id}:` }, { inlineData: { mimeType: im.mime, data: im.b64 } }); }
  }
  const out = await callGemini(parts, COMPARE_SYSTEM);
  const map = new Map<string, AiInput & { explanation: string | null }>();
  for (const r of Array.isArray(out?.comparisons) ? out.comparisons : []) {
    if (!cands.some((c) => c.id === r?.candidate_id)) continue;
    map.set(r.candidate_id, {
      visual: clamp(r.visual_similarity), feature: clamp(r.feature_agreement),
      contradictions: (Array.isArray(r.contradictions) ? r.contradictions : []).filter((x: unknown) => typeof x === "string").slice(0, 3),
      shared: (Array.isArray(r.shared) ? r.shared : []).filter((x: unknown) => typeof x === "string").slice(0, 3),
      explanation: typeof r.explanation === "string" ? r.explanation.slice(0, 200) : null,
    });
  }
  return map;
}
