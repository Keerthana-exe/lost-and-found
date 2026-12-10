/**
 * Local static server for development (`npm run dev`) and production preview (`npm run preview`).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderHtml } from "./build.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preview = process.argv.includes("--preview");
const port = Number(process.env.PORT || (preview ? 4173 : 3000));
const distHtml = path.join(ROOT, "dist", "index.html");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (preview) {
    if (!fs.existsSync(distHtml)) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("dist/index.html not found. Run `npm run build` first.");
      return;
    }
    const candidate = path.join(ROOT, "dist", urlPath === "/" ? "index.html" : urlPath);
    const target = candidate.startsWith(path.join(ROOT, "dist")) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : distHtml;
    const ext = path.extname(target);
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    fs.createReadStream(target).pipe(res);
    return;
  }

  try {
    const { built } = renderHtml(ROOT);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    res.end(built);
  } catch (err) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(err.message);
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`LOST & FOUND ${preview ? "preview" : "dev"} server running at http://localhost:${port}`);
});
