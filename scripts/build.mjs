/**
 * Production build script for LOST & FOUND.
 * Copies index.html into dist/index.html and injects ONLY the public
 * Supabase URL and public anon/publishable key into window.LF_CONFIG.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "dist");
const SRC_HTML = path.join(ROOT, "index.html");
const OUT_HTML = path.join(DIST_DIR, "index.html");

export function loadEnvFiles(rootDir = ROOT) {
  const loaded = {};
  for (const name of [".env", ".env.local"]) {
    const file = path.join(rootDir, name);
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      loaded[key] = val;
    }
  }
  return loaded;
}

function getVar(fileEnv, names) {
  for (const name of names) {
    const val = (process.env[name] ?? fileEnv[name] ?? "").trim();
    if (val) return val;
  }
  return "";
}

function assertPublicAnonKey(anonKey) {
  if (!anonKey) return;
  if (/^sb_secret_/i.test(anonKey)) {
    throw new Error("Refusing to bundle a Supabase secret key (sb_secret_*) into frontend JavaScript.");
  }
  const parts = anonKey.split(".");
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
      if (payload?.role === "service_role") {
        throw new Error("Refusing to bundle a Supabase service_role JWT into frontend JavaScript.");
      }
    } catch (err) {
      if (/Refusing to bundle/.test(err.message)) throw err;
    }
  }
}

export function renderHtml(rootDir = ROOT) {
  const fileEnv = loadEnvFiles(rootDir);
  const supabaseUrl = getVar(fileEnv, [
    "SUPABASE_URL",
    "PUBLIC_SUPABASE_URL",
    "VITE_SUPABASE_URL",
    "NEXT_PUBLIC_SUPABASE_URL",
  ]).replace(/\/+$/, "");
  const supabaseAnonKey = getVar(fileEnv, [
    "SUPABASE_ANON_KEY",
    "PUBLIC_SUPABASE_ANON_KEY",
    "VITE_SUPABASE_ANON_KEY",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  ]);

  assertPublicAnonKey(supabaseAnonKey);

  const html = fs.readFileSync(path.join(rootDir, "index.html"), "utf8");
  const configPattern = /window\.LF_CONFIG\s*=\s*\{[\s\S]*?\};/;
  if (!configPattern.test(html)) {
    throw new Error("Could not find window.LF_CONFIG block in index.html.");
  }

  const replacement = `window.LF_CONFIG = {\n  SUPABASE_URL: ${JSON.stringify(supabaseUrl)},\n  SUPABASE_ANON_KEY: ${JSON.stringify(supabaseAnonKey)}\n};`;
  const built = html.replace(configPattern, replacement);

  // Guard against accidentally leaking private server secrets into the browser bundle
  for (const secretName of ["SUPABASE_SERVICE_ROLE_KEY", "GEMINI_API_KEY", "RESEND_API_KEY", "BREVO_API_KEY"]) {
    const secretVal = (process.env[secretName] ?? fileEnv[secretName] ?? "").trim();
    if (secretVal && secretVal.length > 10 && !secretVal.startsWith("your-") && !secretVal.startsWith("re_your_") && !secretVal.startsWith("xkeysib-your-") && built.includes(secretVal)) {
      throw new Error(`Security check failed: ${secretName} value was found in frontend build output.`);
    }
  }

  return { built, configured: Boolean(supabaseUrl && supabaseAnonKey) };
}

function main() {
  if (!fs.existsSync(SRC_HTML)) {
    throw new Error("Missing index.html at repository root.");
  }
  const { built, configured } = renderHtml(ROOT);
  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.writeFileSync(OUT_HTML, built, "utf8");

  if (!configured) {
    console.warn("Warning: SUPABASE_URL or SUPABASE_ANON_KEY is not set. Set them in .env.local (local) or Vercel Environment Variables (production).");
  } else {
    console.log("Build complete: dist/index.html generated with public Supabase config.");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
