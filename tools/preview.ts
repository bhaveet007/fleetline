// Serves web/dist with the same headers and rewrites as firebase.json. Usage: node tools/preview.ts [port]
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url)), dist = join(root, "web/dist");
const rules = (JSON.parse(readFileSync(join(root, "firebase.json"), "utf8")) as { hosting: { headers: { source: string; headers: { key: string; value: string }[] }[] } }).hosting.headers;
const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const port = Number(process.argv[2] ?? 4187);
createServer((req, res) => {
  const p = normalize(decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname)), f = join(dist, p), hit = f.startsWith(dist) && existsSync(f) && statSync(f).isFile() ? f : join(dist, "index.html");
  for (const r of rules) if (r.source === "**" || p.replaceAll("\\", "/").startsWith("/assets/")) for (const h of r.headers) res.setHeader(h.key, h.value);
  res.setHeader("Content-Type", types[extname(hit)] ?? "application/octet-stream"); res.end(readFileSync(hit));
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}`));
