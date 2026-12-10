// POST { action, ... } — ownership verification and recovery workflow.
// Actions: status | request_verification | submit_answers | review_claim | confirm_recovery
import {
  admin, AiUnavailable, appLink, callGemini, CATEGORIES, emailConfigured, getGeminiModels, handle, HttpError, isUuid, limit,
  refreshReportStatus, releaseAiReservation, requireUser, reserveAi, sendNotification,
} from "../_shared/common.ts";
import {
  itemRecoveredTemplate, ownershipVerificationTemplate, verificationDecisionTemplate, verificationReviewRequestedTemplate,
} from "../_shared/emails.ts";
import { norm, tokens } from "../_shared/scoring.ts";

const TEMPLATE_QUESTIONS = [
  "Can you describe any scratches, dents, stickers or other marks on the item?",
  "What is the approximate model or version, and roughly when did you buy it?",
  "Is there anything inside, attached to, or stored on the item that would be hard to guess?",
  "Can you describe an older photograph or purchase document you could provide, if asked?",
];

const QUESTION_SYSTEM = `You write ownership-verification questions for a lost-and-found service.
You are given private details of a FOUND item that the true owner should know. Write 4 short open questions that only the real owner could answer.
Rules: never reveal or hint at the answers; never quote the private details; do not ask yes/no questions that give the answer away; no questions about personal data like passwords.
Return ONLY JSON: {"questions": [string, string, string, string]}`;

async function loadMatch(adm: any, matchId: unknown) {
  if (!isUuid(matchId)) throw new HttpError(400, "bad_request", "Invalid match.");
  const { data: m } = await adm.from("matches").select("*").eq("id", matchId).maybeSingle();
  if (!m) throw new HttpError(404, "not_found", "Match not found.");
  const { data: lost } = await adm.from("lost_reports").select("*").eq("id", m.lost_report_id).single();
  const { data: found } = await adm.from("found_reports").select("*").eq("id", m.found_report_id).single();
  return { m, lost, found };
}
const clean = (s: unknown, n: number) => (typeof s === "string" ? s.trim().slice(0, n) : "");
const cleanPhone = (s: unknown) => {
  const v = clean(s, 25);
  if (!v) return "";
  return /^[+\d][\d\s().-]{5,24}$/.test(v) ? v : null;
};

handle(async (req) => {
  const user = await requireUser(req);
  const body = await req.json().catch(() => ({}));
  const adm = admin();
  await limit(adm, user.id, "recovery", 60);

  switch (body.action) {
    case "status": {
      const models = getGeminiModels();
      return { gemini: !!Deno.env.get("GEMINI_API_KEY"), email: emailConfigured(), model: models[0], fallbacks: models.slice(1) };
    }

    case "request_verification": {
      const { m, lost, found } = await loadMatch(adm, body.match_id);
      if (lost.user_id !== user.id) throw new HttpError(403, "forbidden", "Only the person who lost the item can start verification.");
      const { data: existing } = await adm.from("verification").select("*").eq("match_id", m.id).maybeSingle();
      if (existing) {
        if (m.status === "suggested") {
          await adm.from("matches").update({ status: "verification_pending", updated_at: new Date().toISOString() }).eq("id", m.id);
        }
        return { verification: existing };
      }
      if (!["suggested", "verification_pending"].includes(m.status)) {
        throw new HttpError(409, "bad_state", "This match can't be verified right now.");
      }

      let questions: string[] = [], generatedBy = "template";
      let resId: number | null = null;
      try {
        resId = await reserveAi(adm, user.id);
        const out = await callGemini([{ text: JSON.stringify({
          category: found.category, brand: found.brand, model: found.model, colour: found.colour,
          private_details: found.private_details, distinctive_features: found.distinctive_features, description: found.description,
        }) }], QUESTION_SYSTEM);
        const secret = tokens(found.private_details);
        questions = (Array.isArray(out?.questions) ? out.questions : [])
          .filter((q: unknown): q is string => typeof q === "string" && q.length > 8)
          .map((q: string) => q.slice(0, 220))
          .filter((q: string) => ![...tokens(q)].some((t) => secret.has(t)));   // drop anything that echoes private details
        if (questions.length) generatedBy = "ai";
      } catch (e) {
        await releaseAiReservation(adm, resId);
        if (!(e instanceof AiUnavailable)) console.error(e);
      }
      for (const t of TEMPLATE_QUESTIONS) { if (questions.length >= 4) break; if (!questions.some((q) => norm(q) === norm(t))) questions.push(t); }

      const items = questions.slice(0, 5).map((text, i) => ({ id: `q${i + 1}`, text }));
      const { data: v, error } = await adm.from("verification").insert({ match_id: m.id, questions: items, generated_by: generatedBy }).select().single();
      if (error) throw error;
      await adm.from("matches").update({ status: "verification_pending", updated_at: new Date().toISOString() }).eq("id", m.id);
      await refreshReportStatus(adm, "lost", lost.id); await refreshReportStatus(adm, "found", found.id);
      let emailStatus = "skipped";
      try {
        emailStatus = await sendNotification(adm, {
          userId: lost.user_id,
          type: "ownership_verification",
          relatedId: m.id,
          idempotencyKey: `ownership_verification:${m.id}:${lost.user_id}`,
          email: ownershipVerificationTemplate({
            reportCode: lost.report_code,
            categoryLabel: CATEGORIES[lost.category] ?? "Item",
            matchUrl: appLink(`/match/${m.id}`),
          }),
        });
      } catch (e) { console.error("ownership_verification notification error:", e); emailStatus = "failed"; }
      return { verification: v, email_status: emailStatus };
    }

    case "submit_answers": {
      const { m, lost, found } = await loadMatch(adm, body.match_id);
      if (lost.user_id !== user.id) throw new HttpError(403, "forbidden", "Only the claimant can answer.");
      const { data: v } = await adm.from("verification").select("*").eq("match_id", m.id).maybeSingle();
      if (!v) throw new HttpError(409, "bad_state", "Verification hasn't been started yet. Click Start verification first.");
      if (v.verification_status === "verified") throw new HttpError(409, "bad_state", "This claim has already been approved.");
      if (v.verification_status === "rejected") throw new HttpError(409, "bad_state", "This claim has already been declined.");
      if (!["questions_issued", "answers_submitted"].includes(v.verification_status)) {
        throw new HttpError(409, "bad_state", "Answers can't be submitted for this claim.");
      }
      const answers: Record<string, string> = {};
      for (const q of v.questions) { const a = clean(body.answers?.[q.id], 500); if (a) answers[q.id] = a; }
      if (!Object.keys(answers).length) throw new HttpError(400, "empty", "Please answer at least one question.");

      let claimantPhone = "";
      if (body.phone !== undefined && String(body.phone).trim() !== "") {
        const parsedPhone = cleanPhone(body.phone);
        if (parsedPhone === null) throw new HttpError(400, "invalid_phone", "Please enter a valid phone number.");
        claimantPhone = parsedPhone;
        await adm.from("profiles").update({ phone: claimantPhone }).eq("id", user.id);
      } else {
        const { data: cp } = await adm.from("profiles").select("phone").eq("id", user.id).maybeSingle();
        claimantPhone = cp?.phone ?? "";
      }
      if (!claimantPhone) {
        throw new HttpError(400, "missing_phone", "Please enter your phone number so contact details can be shared once verified.");
      }

      const { error: upErr } = await adm.from("verification").update({
        claimant_answers: answers,
        verification_status: "answers_submitted",
        answered_at: new Date().toISOString(),
      }).eq("id", v.id);
      if (upErr) throw upErr;
      let emailStatus = "skipped";
      try {
        emailStatus = await sendNotification(adm, {
          userId: found.user_id,
          type: "verification_requested",
          relatedId: m.id,
          idempotencyKey: `verification_requested:${m.id}:${found.user_id}`,
          email: verificationReviewRequestedTemplate({
            reportCode: found.report_code,
            categoryLabel: CATEGORIES[found.category] ?? "Item",
            matchUrl: appLink(`/match/${m.id}`),
          }),
        });
      } catch (e) { console.error("verification_requested notification error:", e); emailStatus = "failed"; }
      return { ok: true, email_status: emailStatus };
    }

    case "review_claim": {
      const { m, lost, found } = await loadMatch(adm, body.match_id);
      const { data: prof } = await adm.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
      if (found.user_id !== user.id && !prof?.is_admin) throw new HttpError(403, "forbidden", "Only the finder can review this claim.");
      const { data: v } = await adm.from("verification").select("*").eq("match_id", m.id).maybeSingle();
      if (!v || v.verification_status !== "answers_submitted") throw new HttpError(409, "bad_state", "There is nothing to review.");
      const approve = body.decision === "approve";
      if (!approve && body.decision !== "reject") throw new HttpError(400, "bad_request", "Invalid decision.");

      let finderContact: string | null = null;
      let finderPhone: string | null = null;
      let claimantContact: string | null = null;
      let claimantPhone: string | null = null;

      if (approve) {
        if (body.phone !== undefined && String(body.phone).trim() !== "") {
          const parsedPhone = cleanPhone(body.phone);
          if (parsedPhone === null) throw new HttpError(400, "invalid_phone", "Please enter a valid phone number.");
          finderPhone = parsedPhone;
          await adm.from("profiles").update({ phone: finderPhone }).eq("id", found.user_id);
        }
        const [{ data: fp }, { data: cp }] = await Promise.all([
          adm.from("profiles").select("email,phone").eq("id", found.user_id).single(),
          adm.from("profiles").select("email,phone").eq("id", lost.user_id).single(),
        ]);
        finderContact = fp?.email ?? null;
        finderPhone = finderPhone || fp?.phone || null;
        claimantContact = cp?.email ?? null;
        claimantPhone = cp?.phone ?? null;
        if (!finderPhone) {
          throw new HttpError(400, "missing_phone", "Please enter your phone number to approve ownership and share contact details.");
        }
      }

      await adm.from("verification").update({
        verification_status: approve ? "verified" : "rejected",
        finder_note: clean(body.note, 400) || null,
        finder_contact: finderContact,
        finder_phone: finderPhone,
        claimant_contact: claimantContact,
        claimant_phone: claimantPhone,
        reviewed_at: new Date().toISOString(),
        reviewed_by: user.id,
      }).eq("id", v.id);
      await adm.from("matches").update({ status: approve ? "verified" : "rejected", updated_at: new Date().toISOString() }).eq("id", m.id);
      await refreshReportStatus(adm, "lost", lost.id); await refreshReportStatus(adm, "found", found.id);
      let emailStatus = "skipped";
      try {
        emailStatus = await sendNotification(adm, {
          userId: lost.user_id,
          type: "verification_updated",
          relatedId: m.id,
          idempotencyKey: `verification_updated:${m.id}:${approve ? "verified" : "rejected"}:${lost.user_id}`,
          email: verificationDecisionTemplate({
            reportCode: lost.report_code,
            categoryLabel: CATEGORIES[lost.category] ?? "Item",
            approved: approve,
            matchUrl: appLink(`/match/${m.id}`),
          }),
        });
      } catch (e) { console.error("verification_updated notification error:", e); emailStatus = "failed"; }
      return { ok: true, email_status: emailStatus };
    }

    case "confirm_recovery": {
      const { m, lost, found } = await loadMatch(adm, body.match_id);
      if (m.status !== "verified") throw new HttpError(409, "bad_state", "Ownership must be verified first.");
      const isLost = lost.user_id === user.id, isFound = found.user_id === user.id;
      if (!isLost && !isFound) throw new HttpError(403, "forbidden", "Not your match.");
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (isLost) patch.lost_confirmed = true;
      if (isFound) patch.found_confirmed = true;
      const both = (isLost || m.lost_confirmed) && (isFound || m.found_confirmed);
      if (both) patch.status = "recovered";
      await adm.from("matches").update(patch).eq("id", m.id);
      if (!both) return { recovered: false, waiting: true };

      const recoveredAt = new Date().toISOString();
      await adm.from("lost_reports").update({ status: "recovered" }).eq("id", lost.id);
      await adm.from("found_reports").update({ status: "recovered" }).eq("id", found.id);
      await adm.from("matches").update({ status: "dismissed" }).eq("status", "suggested")
        .or(`lost_report_id.eq.${lost.id},found_report_id.eq.${found.id}`);

      const matchUrl = appLink(`/match/${m.id}`);
      const recipients = [{ uid: lost.user_id, row: lost }, { uid: found.user_id, row: found }];
      const seenUids = new Set<string>();
      let emailStatus: string | undefined;
      for (const r of recipients) {
        if (seenUids.has(r.uid)) continue;
        seenUids.add(r.uid);
        try {
          const st = await sendNotification(adm, {
            userId: r.uid,
            type: "item_recovered",
            relatedId: m.id,
            idempotencyKey: `item_recovered:${m.id}:${r.uid}`,
            email: itemRecoveredTemplate({
              reportCode: r.row.report_code,
              categoryLabel: CATEGORIES[r.row.category] ?? "Item",
              recoveredAt,
              matchUrl,
            }),
          });
          if (r.uid === user.id || !emailStatus) emailStatus = st;
        } catch (e) {
          console.error("item_recovered notification error:", e);
          emailStatus = "failed";
        }
      }
      return { recovered: true, email_status: emailStatus };
    }

    default:
      throw new HttpError(400, "bad_request", "Unknown action.");
  }
});
