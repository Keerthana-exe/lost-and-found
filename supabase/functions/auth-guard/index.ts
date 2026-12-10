// POST { action: "signup" | "signin_otp" | "resend", email: string }
// Server-side rate limiter for registration, sign-in OTP, and verification resend.
// Enforces:
//   - up to 5 new account registrations per 15-minute window per IP address
//   - separate limits for email OTP requests and verification resends
//   - clear retry-after messages without relying on frontend-only checks
import { admin, env, handle, HttpError, sha256Text } from "../_shared/common.ts";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACTIONS = new Set(["signup", "signin_otp", "resend"]);

function extractClientIp(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip");
  if (cf && cf.trim()) return cf.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const real = req.headers.get("x-real-ip");
  if (real && real.trim()) return real.trim();
  return "unknown";
}

function formatWait(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const mins = Math.ceil(seconds / 60);
  return `${mins} minute${mins === 1 ? "" : "s"}`;
}

function retryMessage(reason: string, retryAfter: number): string {
  const wait = formatWait(retryAfter);
  switch (reason) {
    case "cooldown":
      return `Please wait before requesting another email. Try again in ${wait}.`;
    case "signup_ip_limit":
      return `Too many registrations from this network right now. Please try again in ${wait}.`;
    case "otp_email_limit":
    case "otp_ip_limit":
      return `Too many sign-in code requests. Please try again in ${wait}.`;
    case "resend_email_limit":
    case "resend_ip_limit":
      return `Please wait before requesting another email. Try again in ${wait}.`;
    default:
      return `Too many requests. Please try again in ${wait}.`;
  }
}

handle(async (req) => {
  if (req.method !== "POST") throw new HttpError(405, "method_not_allowed", "Method not allowed.");
  const body = await req.json().catch(() => ({}));
  const action = typeof body?.action === "string" ? body.action.trim() : "";
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";

  if (!ACTIONS.has(action)) throw new HttpError(400, "bad_request", "Invalid auth action.");
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) {
    throw new HttpError(400, "invalid_email", "Please enter a valid email address.");
  }

  const salt = env("SUPABASE_URL", "lost-and-found");
  const ip = extractClientIp(req);
  const [ipHash, emailHash] = await Promise.all([
    sha256Text(`${salt}:ip:${ip}`),
    sha256Text(`${salt}:email:${email}`),
  ]);

  const adm = admin();
  let { data, error } = await adm.rpc("check_auth_rate_limit", {
    p_action: action,
    p_ip_hash: ipHash,
    p_email_hash: emailHash,
  });

  // Fallback to 001's api_usage table if migration 002 hasn't been applied yet
  if (error && (error.code === "PGRST202" || error.code === "42883" || /check_auth_rate_limit/i.test(error.message ?? ""))) {
    data = await fallbackRateLimit(adm, action, ipHash, emailHash);
    error = null;
  }

  if (error) {
    console.error("auth-guard rpc error:", error);
    throw new HttpError(500, "rate_limit_error", "Could not verify request limits. Please try again.");
  }

  if (!data?.allowed) {
    const retryAfter = Math.max(1, Number(data?.retry_after) || 30);
    const reason = String(data?.reason || "rate_limited");
    throw new HttpError(
      429,
      "rate_limited",
      retryMessage(reason, retryAfter),
      { reason, retry_after: retryAfter },
      { "Retry-After": String(retryAfter) },
    );
  }

  return { allowed: true, cooldown_seconds: 30 };
});

async function fallbackRateLimit(adm: ReturnType<typeof admin>, action: string, ipHash: string, emailHash: string) {
  const sinceMs = (ms: number) => new Date(Date.now() - ms).toISOString();
  const ipKind = `auth:${action}:ip:${ipHash.slice(0, 24)}`;
  const emailKind = `auth:${action}:em:${emailHash.slice(0, 24)}`;

  // 30s per-email cooldown
  const { count: recentEmail } = await adm.from("api_usage").select("id", { count: "exact", head: true })
    .eq("kind", emailKind).gte("created_at", sinceMs(30_000));
  if ((recentEmail ?? 0) > 0) return { allowed: false, reason: "cooldown", retry_after: 30 };

  const ipLimit = action === "signup" ? 5 : 15;
  const { count: ipCount } = await adm.from("api_usage").select("id", { count: "exact", head: true })
    .eq("kind", ipKind).gte("created_at", sinceMs(900_000));
  if ((ipCount ?? 0) >= ipLimit) {
    return { allowed: false, reason: action === "signup" ? "signup_ip_limit" : "otp_ip_limit", retry_after: 900 };
  }

  if (action !== "signup") {
    const emailLimit = action === "resend" ? 5 : 6;
    const { count: emCount } = await adm.from("api_usage").select("id", { count: "exact", head: true })
      .eq("kind", emailKind).gte("created_at", sinceMs(900_000));
    if ((emCount ?? 0) >= emailLimit) {
      return { allowed: false, reason: action === "resend" ? "resend_email_limit" : "otp_email_limit", retry_after: 900 };
    }
  }

  await adm.from("api_usage").insert([{ kind: ipKind }, { kind: emailKind }]);
  return { allowed: true, retry_after: 0 };
}
