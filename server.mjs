import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { networkInterfaces } from "node:os";
import {
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEMO_ENTRIES } from "./public/js/samples.js";
import {
  airlineCodeForName,
  airlineNameForCode,
} from "./public/js/airlines.js";

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
const DATA_DIR = process.env.AEROLOG_DATA_DIR
  ? resolve(process.env.AEROLOG_DATA_DIR)
  : join(ROOT, "data");
const UPLOAD_DIR = join(DATA_DIR, "uploads");
const ENTRIES_FILE = join(DATA_DIR, "entries.json");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";

const MAX_JSON_BODY = 20 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

await mkdir(UPLOAD_DIR, { recursive: true });

let operationQueue = Promise.resolve();
function exclusive(task) {
  const next = operationQueue.then(task, task);
  operationQueue = next.catch(() => {});
  return next;
}

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function apiError(res, status, message) {
  json(res, status, { error: message });
}

async function readBody(req, limit = MAX_JSON_BODY) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("请求体过大"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    throw Object.assign(new Error("JSON 格式无效"), { status: 400 });
  }
}

function cleanText(value, max = 300) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeEntry(input, previous = {}) {
  const registration = cleanText(input.registration, 40).toUpperCase();
  if (!registration) {
    throw Object.assign(new Error("请填写飞机注册号"), { status: 400 });
  }
  const shotAt = cleanText(input.shotAt, 40);
  if (!shotAt) {
    throw Object.assign(new Error("请填写拍摄时间"), { status: 400 });
  }
  const now = new Date().toISOString();
  const rawAirline = cleanText(input.airline, 120);
  const airlineCode = (
    cleanText(input.airlineCode, 8) || airlineCodeForName(rawAirline)
  ).toUpperCase();
  const airline =
    rawAirline ||
    airlineNameForCode(airlineCode) ||
    (airlineCode === previous.airlineCode ? previous.airline || "" : "");
  const liveryName = cleanText(input.liveryName, 120);
  const specialLivery = Boolean(input.specialLivery ?? previous.specialLivery);
  return {
    id: previous.id || cleanText(input.id, 80) || randomUUID(),
    registration,
    aircraftType: cleanText(input.aircraftType, 120),
    airline,
    airlineCode,
    shotAt,
    shotOffset: cleanText(input.shotOffset, 8),
    shotTimezone: cleanText(input.shotTimezone, 60),
    airport: cleanText(input.airport, 120),
    spot: cleanText(input.spot, 160),
    device: cleanText(input.device, 120),
    lens: cleanText(input.lens, 120),
    notes: cleanText(input.notes, 2000),
    specialLivery,
    liveryName: specialLivery ? liveryName : "",
    photo:
      typeof input.photo === "string" && input.photo.length <= 13_000_000
        ? input.photo
        : previous.photo || "",
    demo: Boolean(input.demo ?? previous.demo),
    createdAt: previous.createdAt || cleanText(input.createdAt, 40) || now,
    updatedAt: now,
  };
}

let entriesCache = null;

async function loadEntries() {
  if (entriesCache) return entriesCache;
  try {
    const raw = await readFile(ENTRIES_FILE, "utf8");
    const parsed = JSON.parse(raw);
    entriesCache = Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    entriesCache = DEMO_ENTRIES.map((entry) => ({ ...entry }));
    await persistEntries(entriesCache);
  }
  return entriesCache;
}

async function persistEntries(entries) {
  const temp = `${ENTRIES_FILE}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  await rename(temp, ENTRIES_FILE);
  entriesCache = entries;
}

function publicEntry(entry) {
  return entry;
}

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
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function securityHeaders(contentType, cacheControl) {
  return {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  };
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
    ...securityHeaders(type, cache),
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

function safeResolve(base, requestPath) {
  const decoded = decodeURIComponent(requestPath);
  const normalized = normalize(decoded).replace(/^([.][.][/\\])+/, "");
  const full = resolve(base, `.${sep}${normalized}`);
  return full.startsWith(`${resolve(base)}${sep}`) || full === resolve(base)
    ? full
    : null;
}

function detectImage(buffer) {
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    buffer.length > 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  if (buffer.length > 6 && buffer.subarray(0, 3).toString("ascii") === "GIF") {
    return { ext: "gif", mime: "image/gif" };
  }
  return null;
}

async function handleApi(req, res, pathname, url) {
  if (pathname === "/api/health" && req.method === "GET") {
    let count = 0;
    try {
      count = (await loadEntries()).length;
    } catch {
      /* report health even if the store is temporarily unreadable */
    }
    return json(res, 200, {
      ok: true,
      service: "aerolog-cloud",
      entries: count,
      time: new Date().toISOString(),
    });
  }

  if (pathname === "/api/entries" && req.method === "GET") {
    return exclusive(async () => {
      const entries = await loadEntries();
      return json(res, 200, {
        entries: entries.map(publicEntry),
        updatedAt: new Date().toISOString(),
      });
    });
  }

  if (pathname === "/api/entries" && req.method === "POST") {
    const input = await readJson(req);
    return exclusive(async () => {
      const entries = await loadEntries();
      const existingIndex = input.id
        ? entries.findIndex((entry) => entry.id === input.id)
        : -1;
      if (existingIndex >= 0) {
        entries[existingIndex] = normalizeEntry(input, entries[existingIndex]);
        await persistEntries(entries);
        return json(res, 200, { entry: publicEntry(entries[existingIndex]) });
      }
      const entry = normalizeEntry(input);
      if (entries.some((item) => item.id === entry.id)) entry.id = randomUUID();
      entries.unshift(entry);
      await persistEntries(entries);
      return json(res, 201, { entry: publicEntry(entry) });
    });
  }

  if (pathname === "/api/entries" && req.method === "DELETE") {
    if (url.searchParams.get("confirm") !== "all") {
      return apiError(res, 400, "需要确认清空操作");
    }
    return exclusive(async () => {
      await persistEntries([]);
      return json(res, 200, { ok: true });
    });
  }

  const entryMatch = pathname.match(/^\/api\/entries\/([^/]+)$/);
  if (entryMatch) {
    const id = decodeURIComponent(entryMatch[1]);
    if (req.method === "PUT" || req.method === "PATCH") {
      const input = await readJson(req);
      return exclusive(async () => {
        const entries = await loadEntries();
        const index = entries.findIndex((entry) => entry.id === id);
        if (index < 0) return apiError(res, 404, "没有找到这条档案");
        entries[index] = normalizeEntry({ ...entries[index], ...input }, entries[index]);
        await persistEntries(entries);
        return json(res, 200, { entry: publicEntry(entries[index]) });
      });
    }
    if (req.method === "DELETE") {
      return exclusive(async () => {
        const entries = await loadEntries();
        const next = entries.filter((entry) => entry.id !== id);
        if (next.length === entries.length) return apiError(res, 404, "没有找到这条档案");
        await persistEntries(next);
        return json(res, 200, { ok: true });
      });
    }
  }

  if (pathname === "/api/uploads" && req.method === "POST") {
    const body = await readJson(req);
    const match =
      typeof body.dataUrl === "string"
        ? body.dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/)
        : null;
    if (!match) return apiError(res, 400, "图片数据无效");
    const buffer = Buffer.from(match[2], "base64");
    if (!buffer.length) return apiError(res, 400, "图片为空");
    if (buffer.length > MAX_UPLOAD_BYTES) return apiError(res, 413, "图片不能超过 8MB");
    const detected = detectImage(buffer);
    if (!detected) return apiError(res, 415, "仅支持 JPG、PNG、WebP 或 GIF 图片");
    const filename = `${Date.now()}-${randomUUID().slice(0, 8)}.${detected.ext}`;
    await writeFile(join(UPLOAD_DIR, filename), buffer);
    return json(res, 201, { url: `/uploads/${filename}`, bytes: buffer.length });
  }

  const uploadMatch = pathname.match(/^\/api\/uploads\/([A-Za-z0-9._-]+)$/);
  if (uploadMatch && req.method === "DELETE") {
    const filename = uploadMatch[1];
    if (!/^[A-Za-z0-9._-]+\.(jpg|png|webp|gif)$/.test(filename)) {
      return apiError(res, 400, "文件名无效");
    }
    try {
      await unlink(join(UPLOAD_DIR, filename));
    } catch {
      /* already gone */
    }
    return json(res, 200, { ok: true });
  }

  return apiError(res, 404, "接口不存在");
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (pathname.startsWith("/api/")) {
      return await handleApi(req, res, pathname, url);
    }

    if (pathname.startsWith("/uploads/")) {
      const safeName = pathname.slice("/uploads/".length);
      if (!/^[A-Za-z0-9._-]+$/.test(safeName)) {
        res.writeHead(400, securityHeaders("text/plain; charset=utf-8", "no-store"));
        return res.end("Bad request");
      }
      const served = await serveFile(req, res, join(UPLOAD_DIR, safeName), 31536000);
      if (!served) {
        res.writeHead(404, securityHeaders("text/plain; charset=utf-8", "no-store"));
        return res.end("Not found");
      }
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, securityHeaders("text/plain; charset=utf-8", "no-store"));
      return res.end("Method not allowed");
    }

    const requestPath = pathname === "/" ? "/index.html" : pathname;
    const filePath = safeResolve(PUBLIC_DIR, requestPath);
    if (!filePath) {
      res.writeHead(400, securityHeaders("text/plain; charset=utf-8", "no-store"));
      return res.end("Bad request");
    }
    const cache = pathname.startsWith("/assets/") ? 86400 : 0;
    const served = await serveFile(req, res, filePath, cache);
    if (!served) {
      if (!extname(requestPath)) {
        const fallback = await serveFile(req, res, join(PUBLIC_DIR, "index.html"), 0);
        if (fallback) return;
      }
      res.writeHead(404, securityHeaders("text/plain; charset=utf-8", "no-store"));
      res.end("Not found");
    }
  } catch (error) {
    console.error("[aerolog]", error);
    if (!res.headersSent) {
      const status = error.status || 500;
      apiError(res, status, status === 500 ? "服务器开小差了" : error.message);
    } else {
      res.end();
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  AEROLOG cloud is running`);
  console.log(
    `  Local:   http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`,
  );
  if (HOST === "0.0.0.0") {
    const addresses = Object.values(networkInterfaces())
      .flat()
      .filter((item) => item && item.family === "IPv4" && !item.internal)
      .map((item) => item.address);
    console.log("  Network: enabled — open one of these on a phone on the same Wi-Fi:");
    for (const address of addresses) {
      console.log(`           http://${address}:${PORT}`);
    }
  }
  console.log(`  Data:    ${ENTRIES_FILE}`);
  console.log(`  Uploads: ${UPLOAD_DIR}\n`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
process.on("SIGINT", () => server.close(() => process.exit(0)));
