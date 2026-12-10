/**
 * Automated pre-deployment checks:
 * 1. Runs production build (`dist/index.html`)
 * 2. Parses all inline <script> blocks in dist/index.html for JS syntax validity
 * 3. Scans tracked config/template files for accidentally committed secrets
 */
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { renderHtml } from "./build.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const { built } = renderHtml(ROOT);
fs.mkdirSync(path.join(ROOT, "dist"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "dist", "index.html"), built, "utf8");

// 1. Validate inline script syntax
const scriptMatches = [...built.matchAll(/<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi)];
let inlineCount = 0;
for (const m of scriptMatches) {
  const code = m[1].trim();
  if (!code) continue;
  inlineCount++;
  new vm.Script(code, { filename: `dist/index.html#script-${inlineCount}` });
}
console.log(`OK: Verified syntax of ${inlineCount} inline <script> blocks in dist/index.html.`);

// 2. Scan safe template/source files for accidental real API keys
const FILES_TO_SCAN = [
  "index.html",
  ".env.example",
  "supabase/.env.production.example",
  "supabase/config.toml",
  "README.md",
  "vercel.json",
  "package.json",
];
const SECRET_PATTERNS = [
  { name: "Resend API key", re: /\bre_(?!your_)[A-Za-z0-9_]{12,}\b/ },
  { name: "Brevo API key", re: /\bxkeysib-(?!your-)[A-Za-z0-9-]{16,}\b/ },
  { name: "Google/Gemini API key", re: /\b(?:AIza|AQ\.)[A-Za-z0-9_-]{16,}\b/ },
  { name: "Supabase secret key", re: /\bsb_secret_[A-Za-z0-9_-]{12,}\b/ },
  { name: "JWT token", re: /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}\b/ },
];

for (const rel of FILES_TO_SCAN) {
  const p = path.join(ROOT, rel);
  if (!fs.existsSync(p)) continue;
  const text = fs.readFileSync(p, "utf8");
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(text)) {
      throw new Error(`Security check failed: ${name} pattern detected in ${rel}`);
    }
  }
}
console.log("OK: No real API keys or JWT secrets found in tracked source/template files.");
