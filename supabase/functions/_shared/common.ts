// Shared helpers for all Edge Functions: auth, CORS, Gemini, rate limits, email, photo analysis.
import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import { encodeBase64 } from "https://deno.land/std@0.224.0/encoding/base64.ts";
import { RenderedEmail } from "./emails.ts";

export const CATEGORIES: Record<string, string> = {
  phone: "Phone", laptop_tablet: "Laptop or tablet", headphones_audio: "Headphones & audio", wallet_bag: "Wallet or bag",
  keys: "Keys", id_documents: "ID or documents", jewellery_watch: "Jewellery or watch", clothing: "Clothing",
  glasses: "Glasses", bottle_container: "Bottle or lunchbox", books_stationery: "Books & stationery",
  sports_gear: "Sports gear", other: "Other",
};
export const ACTIVE = ["submitted", "analysing", "searching", "potential_match", "verification_pending", "verified"];
export const env = (k: string, d = "") => Deno.env.get(k) ?? d;
export const envNum = (k: string, d: number) => { const n = Number(Deno.env.get(k)); return Number.isFinite(n) && n > 0 ? n : d; };
export const isUuid = (s: unknown) => typeof s === "string" && /^[0-9a-f-]{36}$/i.test(s);

// ---------- HTTP ----------
function resolveCorsOrigin(req?: Request): string {
  const raw = env("ALLOWED_ORIGIN", "*").trim();
  if (!raw || raw === "*") return "*";
  const allowed = raw.split(",").map((o) => o.trim().replace(/\/+$/, "")).filter(Boolean);
  if (!allowed.length) return "*";
  const reqOrigin = req?.headers.get("Origin")?.trim().replace(/\/+$/, "");
  if (reqOrigin && allowed.includes(reqOrigin)) return reqOrigin;
  return allowed[0];
}

export function corsHeaders(req?: Request): Record<string, string> {
  const origin = resolveCorsOrigin(req);
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
  if (origin !== "*") headers["Vary"] = "Origin";
  return headers;
}

export const cors = corsHeaders();

export const json = (body: unknown, status = 200, extraHeaders: Record<string, string> = {}, req?: Request) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(req), "Content-Type": "application/json", ...extraHeaders } });

export class HttpError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra?: Record<string, unknown>,
    public headers?: Record<string, string>,
  ) { super(message); }
}
export class AiUnavailable extends Error {
  constructor(public code: "quota_exhausted" | "ai_not_configured" | "ai_failed", message: string) { super(message); }
}

export function handle(fn: (req: Request) => Promise<unknown>) {
  Deno.serve(async (req) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders(req) });
    try {
      const res = await fn(req);
      return res instanceof Response ? res : json(res, 200, {}, req);
    }
    catch (e) {
      if (e instanceof HttpError) return json({ error: e.code, message: e.message, ...(e.extra ?? {}) }, e.status, e.headers, req);
      if (e instanceof AiUnavailable) return json({ error: e.code, message: e.message }, e.code === "quota_exhausted" ? 429 : 503, {}, req);
      console.error(e);
      return json({ error: "internal", message: "Something went wrong on our side. Your data is safe." }, 500, {}, req);
    }
  });
}

export const admin = (): SupabaseClient =>
  createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

export async function requireUser(req: Request) {
  const auth = req.headers.get("Authorization");
  if (!auth) throw new HttpError(401, "unauthenticated", "Please sign in.");
  const client = createClient(env("SUPABASE_URL"), env("SUPABASE_ANON_KEY"), {
    global: { headers: { Authorization: auth } }, auth: { persistSession: false },
  });
  const { data, error } = await client.auth.getUser();
  if (error || !data.user) throw new HttpError(401, "unauthenticated", "Your session has expired. Please sign in again.");
  return data.user;
}

// ---------- Usage limits ----------
const since = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Per-user rate limit for any kind of call. Throws 429 when exceeded. */
export async function limit(adm: SupabaseClient, userId: string, kind: string, max: number, windowMs = 3600_000) {
  const { count } = await adm.from("api_usage").select("id", { count: "exact", head: true })
    .eq("user_id", userId).eq("kind", kind).gte("created_at", since(windowMs));
  if ((count ?? 0) >= max) throw new HttpError(429, "rate_limited", "You're doing that a bit too often. Please try again in a little while.");
  await adm.from("api_usage").insert({ user_id: userId, kind });
}

/** Reserve one Gemini request against the per-user and global (free-tier) budgets. Returns row id so failed calls can release it. */
export async function reserveAi(adm: SupabaseClient, userId: string): Promise<number | null> {
  if (!env("GEMINI_API_KEY")) throw new AiUnavailable("ai_not_configured", "AI analysis isn't configured on the server yet.");
  const daily = envNum("GEMINI_DAILY_BUDGET", 60);
  const { count: day } = await adm.from("api_usage").select("id", { count: "exact", head: true }).eq("kind", "gemini").gte("created_at", since(86400_000));
  if ((day ?? 0) >= daily) throw new AiUnavailable("quota_exhausted", "The daily AI analysis allowance has been used up.");
  const { count: hour } = await adm.from("api_usage").select("id", { count: "exact", head: true })
    .eq("kind", "gemini").eq("user_id", userId).gte("created_at", since(3600_000));
  if ((hour ?? 0) >= envNum("GEMINI_USER_HOURLY", 20)) throw new AiUnavailable("quota_exhausted", "AI analysis limit reached for now.");
  const { data } = await adm.from("api_usage").insert({ user_id: userId, kind: "gemini" }).select("id").single();
  return data?.id ?? null;
}

export async function releaseAiReservation(adm: SupabaseClient, id: number | null) {
  if (id != null) await adm.from("api_usage").delete().eq("id", id);
}

// ---------- Gemini ----------
const DEFAULT_GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.5-flash",
  "gemini-3.6-flash",
  "gemini-flash-lite-latest",
  "gemini-flash-latest",
  "gemini-3.8-flash",
];

export function getGeminiModels(): string[] {
  const primary = env("GEMINI_MODEL", "gemini-3.5-flash-lite").trim();
  const extra = env("GEMINI_FALLBACK_MODELS", "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  const chain: string[] = [];
  for (const m of [primary, ...extra, ...DEFAULT_GEMINI_MODELS]) {
    if (m && !seen.has(m)) {
      seen.add(m);
      chain.push(m);
    }
  }
  return chain;
}

function geminiEndpointUrls(model: string): string[] {
  const m = encodeURIComponent(model);
  return [
    `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`,
    `https://aiplatform.googleapis.com/v1/publishers/google/models/${m}:generateContent`,
  ];
}

export async function callGemini(parts: unknown[], system: string): Promise<any> {
  const key = env("GEMINI_API_KEY").trim();
  if (!key) throw new AiUnavailable("ai_not_configured", "AI analysis isn't configured on the server yet.");

  const models = getGeminiModels();
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts }],
    generationConfig: { responseMimeType: "application/json", temperature: 0.2, maxOutputTokens: 4096 },
  };

  let sawQuota = false;
  let lastErr = "";

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const urls = geminiEndpointUrls(model);

    for (const url of urls) {
      let tryNextUrl = false;

      for (let attempt = 0; attempt < 2; attempt++) {
        let res: Response;
        try {
          res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify(body),
          });
        } catch (netErr) {
          lastErr = `network error on ${model}: ${String(netErr).slice(0, 120)}`;
          tryNextUrl = true;
          break;
        }

        if (res.status === 401 || res.status === 403) {
          const detail = (await res.text()).slice(0, 200);
          lastErr = `auth ${res.status} on ${model}`;
          console.warn("Gemini auth rejected on endpoint", url, res.status, detail);
          tryNextUrl = true;
          break;
        }
        if (res.status === 429) {
          sawQuota = true;
          lastErr = `quota 429 on ${model}`;
          console.warn(`Gemini ${model} quota exhausted (429); trying next fallback model.`);
          break;
        }
        if (res.status === 404 || res.status === 400) {
          const detail = (await res.text()).slice(0, 200);
          lastErr = `status ${res.status} on ${model}`;
          console.warn(`Gemini ${model} returned ${res.status} on ${url}: ${detail}`);
          break; // try next model in chain
        }
        if (res.status === 500 || res.status === 503) {
          lastErr = `status ${res.status} on ${model}`;
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }
          console.warn(`Gemini ${model} returned ${res.status}; trying next fallback model.`);
          break;
        }
        if (!res.ok) {
          lastErr = `status ${res.status} on ${model}`;
          console.error("Gemini error", model, res.status, (await res.text()).slice(0, 300));
          break;
        }

        const data = await res.json().catch(() => null);
        const text: string | undefined = data?.candidates?.[0]?.content?.parts
          ?.filter((p: any) => !p.thought && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("");
        if (!text) {
          lastErr = `empty response on ${model}`;
          break;
        }
        try {
          const parsed = JSON.parse(text.replace(/^```json\s*|```\s*$/g, "").trim());
          if (i > 0) console.info(`Gemini succeeded using fallback model: ${model}`);
          return parsed;
        } catch {
          lastErr = `invalid json on ${model}`;
        }
      }

      if (!tryNextUrl) break;
    }
  }

  console.error("All Gemini models failed:", lastErr);
  if (sawQuota) throw new AiUnavailable("quota_exhausted", "Gemini free-tier quota reached across available models.");
  throw new AiUnavailable("ai_failed", `The AI service didn't respond properly (${lastErr || "unknown error"}).`);
}

// ---------- Storage ----------
export async function sha256(buf: ArrayBuffer | Uint8Array) {
  const d = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const sha256Text = (s: string) => sha256(new TextEncoder().encode(s));

export async function downloadImage(adm: SupabaseClient, bucket: string, path: string, maxBytes = 2_500_000) {
  const { data, error } = await adm.storage.from(bucket).download(path);
  if (error || !data) return null;
  const bytes = new Uint8Array(await data.arrayBuffer());
  let mime = data.type || "";
  if (!/^image\//.test(mime)) {
    if (/\.png$/i.test(path)) mime = "image/png";
    else if (/\.webp$/i.test(path)) mime = "image/webp";
    else if (/\.jpe?g$/i.test(path)) mime = "image/jpeg";
  }
  if (bytes.length > maxBytes || !/^image\//.test(mime)) return null;
  return { mime, b64: encodeBase64(bytes), hash: await sha256(bytes) };
}

// ---------- Photo analysis (found items) ----------
const ANALYSIS_SYSTEM = `You identify lost-and-found objects from photographs for a recovery service.
Rules:
- Separate what you DIRECTLY SEE ("observed": readable text, visible logos, colours, materials, shape, damage) from what you reasonably INFER ("inferred") and what you cannot determine ("unknown").
- NEVER invent a brand or model. A brand is "observed" only if a logo or text is clearly visible. Ordinary unbranded-looking items must have brand null. If you suspect a brand from design alone, put it in "inferred" with confidence "low" and do NOT put it in suggested_form.
- Models: only if printed/engraved text clearly shows it. Otherwise null.
- If you see serial numbers, personal names, ID numbers, card numbers or phone numbers, set contains_sensitive_text true and DO NOT copy them anywhere in the output.
- Keep descriptions neutral and factual. Never guess personal information.
Return ONLY JSON in this shape:
{"category": one of ${Object.keys(CATEGORIES).join("|")},
 "observed": {"product_type": string|null, "brand": string|null, "model": string|null, "colour": string|null, "material": string|null, "visible_logos": string[], "distinctive_characteristics": string[], "visible_damage": string[], "other_features": string[]},
 "inferred": [{"field": string, "value": string, "confidence": "low"|"medium"|"high", "reason": string}],
 "unknown": string[],
 "contains_sensitive_text": boolean,
 "suggested_form": {"item_name": string, "brand": string|null, "model": string|null, "colour": string|null, "description": string, "distinctive_features": string}}`;

const str = (v: unknown, n = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null);
const strArr = (v: unknown, n = 8) => (Array.isArray(v) ? v.map((x) => str(x, 120)).filter(Boolean).slice(0, n) as string[] : []);

export function sanitizeAnalysis(raw: any) {
  const o = raw?.observed ?? {}, s = raw?.suggested_form ?? {};
  return {
    category: raw?.category in CATEGORIES ? raw.category : "other",
    observed: {
      product_type: str(o.product_type), brand: str(o.brand, 80), model: str(o.model, 80), colour: str(o.colour, 60),
      material: str(o.material, 80), visible_logos: strArr(o.visible_logos), distinctive_characteristics: strArr(o.distinctive_characteristics),
      visible_damage: strArr(o.visible_damage), other_features: strArr(o.other_features),
    },
    inferred: (Array.isArray(raw?.inferred) ? raw.inferred : []).slice(0, 8).map((i: any) => ({
      field: str(i?.field, 40), value: str(i?.value, 120), reason: str(i?.reason, 200),
      confidence: ["low", "medium", "high"].includes(i?.confidence) ? i.confidence : "low",
    })).filter((i: any) => i.field && i.value),
    unknown: strArr(raw?.unknown, 12),
    contains_sensitive_text: !!raw?.contains_sensitive_text,
    suggested_form: {
      item_name: str(s.item_name, 120) ?? str(o.product_type, 120) ?? "", brand: str(s.brand, 80), model: str(s.model, 80),
      colour: str(s.colour, 60), description: str(s.description, 600) ?? "", distinctive_features: str(s.distinctive_features, 400) ?? "",
    },
  };
}

/** Analyse photos already stored in a private bucket. Cached by image hash. */
export async function analysePhotos(adm: SupabaseClient, userId: string, bucket: string, paths: string[]) {
  const imgs = [];
  for (const p of paths.slice(0, 4)) {
    if (!p.startsWith(`${userId}/`)) throw new HttpError(403, "forbidden", "You can only analyse your own uploads.");
    const img = await downloadImage(adm, bucket, p);
    if (img) imgs.push(img);
  }
  if (!imgs.length) throw new HttpError(400, "no_images", "We couldn't read those photos. Try uploading them again.");
  const cacheKey = "photo:" + await sha256(new TextEncoder().encode(imgs.map((i) => i.hash).sort().join(",")));
  const { data: hit } = await adm.from("ai_cache").select("result").eq("key", cacheKey).maybeSingle();
  if (hit) return { analysis: hit.result, cached: true };

  const resId = await reserveAi(adm, userId);
  try {
    const parts: unknown[] = [{ text: "Analyse these photographs of one found item. Photos may show the same item from different angles." },
      ...imgs.map((i) => ({ inlineData: { mimeType: i.mime, data: i.b64 } }))];
    const analysis = sanitizeAnalysis(await callGemini(parts, ANALYSIS_SYSTEM));
    await adm.from("ai_cache").upsert({ key: cacheKey, kind: "photo", result: analysis });
    return { analysis, cached: false };
  } catch (e) {
    await releaseAiReservation(adm, resId);
    throw e;
  }
}

// ---------- Email (Brevo or Resend free tier) ----------
export const emailConfigured = () =>
  !!(env("BREVO_API_KEY").trim() && env("BREVO_FROM").trim()) || !!env("RESEND_API_KEY").trim();

function parseSender(raw: string): { name: string; email: string } {
  const m = raw.trim().match(/^(.+?)\s*<([^>]+)>$/);
  if (m) return { name: m[1].trim().replace(/^["']|["']$/g, ""), email: m[2].trim() };
  return { name: "LOST & FOUND", email: raw.trim() };
}

export function appLink(hashPath: string): string {
  const base = env("APP_URL").trim().replace(/\/+$/, "");
  if (!base) return "";
  return `${base}/#/${hashPath.replace(/^#?\/+/, "")}`;
}

export const STATUS_LABELS: Record<string, string> = {
  submitted: "Submitted",
  analysing: "Checking for matches",
  searching: "Searching for matches",
  potential_match: "Potential match found",
  verification_pending: "Verification in progress",
  verified: "Ownership verified",
  recovered: "Recovered",
  closed: "Closed",
};

export interface NotifyOptions {
  userId: string;
  type: string;
  email: RenderedEmail;
  relatedId?: string;
  idempotencyKey?: string;
}

export async function sendNotification(adm: SupabaseClient, opts: NotifyOptions): Promise<"sent" | "failed" | "not_configured" | "skipped"> {
  const { userId, type, email, relatedId, idempotencyKey } = opts;

  if (idempotencyKey) {
    const { data: existing } = await adm.from("notifications").select("id")
      .eq("idempotency_key", idempotencyKey).in("delivery_status", ["sending", "sent"]).limit(1).maybeSingle();
    if (existing) return "skipped";
  }

  let claimId: string | null = null;
  let legacySchema = false;

  // Atomically claim the idempotency slot before talking to Resend.
  const { data: claim, error: claimErr } = await adm.from("notifications").insert({
    user_id: userId,
    notification_type: type,
    delivery_status: "sending",
    related_id: relatedId ?? null,
    idempotency_key: idempotencyKey ?? null,
    subject: email.subject,
  }).select("id").single();

  if (claimErr) {
    if (claimErr.code === "23505") return "skipped";
    // Fallback if migration 002 columns/constraints aren't applied yet
    if (claimErr.code === "42703" || claimErr.code === "23514" || claimErr.code === "PGRST204") {
      legacySchema = true;
      if (relatedId) {
        const { count } = await adm.from("notifications").select("id", { count: "exact", head: true })
          .eq("user_id", userId).eq("notification_type", type).eq("related_id", relatedId).eq("delivery_status", "sent");
        if ((count ?? 0) > 0) return "skipped";
      }
    } else {
      throw claimErr;
    }
  } else {
    claimId = claim.id;
  }

  let status: "sent" | "failed" | "not_configured" | "skipped" = "sent";
  let error: string | null = null;
  let providerId: string | null = null;

  const { data: prof } = await adm.from("profiles").select("email").eq("id", userId).maybeSingle();

  if (!emailConfigured()) {
    status = "not_configured";
  } else if (!prof?.email) {
    status = "skipped";
    error = "missing_recipient_email";
  } else {
    const { count } = await adm.from("notifications").select("id", { count: "exact", head: true })
      .eq("delivery_status", "sent").gte("created_at", since(86400_000));
    if ((count ?? 0) >= envNum("EMAIL_DAILY_LIMIT", 90)) {
      status = "skipped";
      error = "daily_limit_reached";
    } else {
      try {
        const brevoKey = env("BREVO_API_KEY").trim();
        const brevoFrom = env("BREVO_FROM").trim();
        let res: Response;
        if (brevoKey && brevoFrom) {
          res = await fetch("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: {
              "api-key": brevoKey,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: JSON.stringify({
              sender: parseSender(brevoFrom),
              to: [{ email: prof.email }],
              subject: email.subject,
              htmlContent: email.html,
              textContent: email.text,
            }),
          });
          if (!res.ok) {
            status = "failed";
            error = (await res.text()).slice(0, 300);
          } else {
            const payload = await res.json().catch(() => null);
            providerId = typeof payload?.messageId === "string" ? payload.messageId : null;
          }
        } else {
          const headers: Record<string, string> = {
            Authorization: `Bearer ${env("RESEND_API_KEY")}`,
            "Content-Type": "application/json",
          };
          if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey.slice(0, 250);
          res = await fetch("https://api.resend.com/emails", {
            method: "POST",
            headers,
            body: JSON.stringify({
              from: env("RESEND_FROM", "Lost & Found <onboarding@resend.dev>"),
              to: [prof.email],
              subject: email.subject,
              html: email.html,
              text: email.text,
            }),
          });
          if (!res.ok) {
            status = "failed";
            error = (await res.text()).slice(0, 300);
          } else {
            const payload = await res.json().catch(() => null);
            providerId = typeof payload?.id === "string" ? payload.id : null;
          }
        }
      } catch (e) {
        status = "failed";
        error = String(e).slice(0, 300);
      }
    }
  }

  if (legacySchema || !claimId) {
    await adm.from("notifications").insert({
      user_id: userId,
      notification_type: type,
      delivery_status: status,
      related_id: relatedId ?? null,
      error,
    });
  } else {
    await adm.from("notifications").update({
      delivery_status: status,
      error,
      provider_id: providerId,
    }).eq("id", claimId);
  }

  return status;
}

export async function notify(adm: SupabaseClient, userId: string, type: string, subject: string, message: string, relatedId?: string) {
  const link = appLink("/dashboard");
  const html = `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;color:#292923;line-height:1.5">
    <h2 style="font-size:18px;margin:0 0 12px">LOST &amp; FOUND</h2><p>${message}</p>
    ${link ? `<p><a href="${link}" style="display:inline-block;background:#455744;color:#FCF9F2;padding:10px 16px;border-radius:8px;text-decoration:none">Open your dashboard</a></p>` : ""}
    <p style="font-size:12px;color:#77766B">Helping lost belongings find their way home.</p></div>`;
  return sendNotification(adm, {
    userId,
    type,
    relatedId,
    email: { subject, html, text: `${subject}\n\n${message}${link ? `\n\n${link}` : ""}` },
  });
}

// ---------- Report status helper ----------
export async function refreshReportStatus(adm: SupabaseClient, type: "lost" | "found", id: string) {
  const table = type === "lost" ? "lost_reports" : "found_reports";
  const col = type === "lost" ? "lost_report_id" : "found_report_id";
  const { data: r } = await adm.from(table).select("status").eq("id", id).maybeSingle();
  if (!r || ["recovered", "closed"].includes(r.status)) return;
  const { data: ms } = await adm.from("matches").select("status").eq(col, id);
  const has = (s: string) => (ms ?? []).some((m) => m.status === s);
  const next = has("recovered") ? "recovered" : has("verification_pending") ? "verification_pending" : has("verified") ? "verified"
    : has("suggested") ? "potential_match" : "searching";
  if (next !== r.status) await adm.from(table).update({ status: next }).eq("id", id);
}
