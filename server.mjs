// Tiny static preview server for local development only.
// AEROLOG itself is a pure static site; there is no backend or cloud API.
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".zip": "application/zip",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function headers(type, cache = "no-cache") {
  return {
    "Content-Type": type,
    "Cache-Control": cache,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
}

function safeResolve(base, requestPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const normalized = normalize(decoded).replace(/^([.][.][/\\])+/, "");
  const root = resolve(base);
  const full = resolve(root, `.${sep}${normalized}`);
  return full === root || full.startsWith(`${root}${sep}`) ? full : null;
}

async function serveFile(req, res, filePath, cacheSeconds = 0) {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    return false;
  }
  if (!info.isFile()) return false;
  const type = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
  const cache = cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : "no-cache";
  res.writeHead(200, {
    ...headers(type, cache),
    "Content-Length": info.size,
    "Last-Modified": info.mtime.toUTCString(),
  });
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  createReadStream(filePath).pipe(res);
  return true;
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, headers("text/plain; charset=utf-8"));
      return res.end("Method not allowed");
    }
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const requestPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const filePath = safeResolve(PUBLIC_DIR, requestPath);
    if (!filePath) {
      res.writeHead(400, headers("text/plain; charset=utf-8"));
      return res.end("Bad request");
    }
    const cache = url.pathname.startsWith("/assets/") ? 86400 : 0;
    if (await serveFile(req, res, filePath, cache)) return;
    res.writeHead(404, headers("text/plain; charset=utf-8"));
    res.end("Not found");
  } catch (error) {
    console.error("[aerolog static preview]", error);
    if (!res.headersSent) {
      res.writeHead(500, headers("text/plain; charset=utf-8"));
      res.end("Internal error");
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  AEROLOG static preview (no backend, no cloud API)`);
  console.log(`  http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}\n`);
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
