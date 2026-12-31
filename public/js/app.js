import { freshDemoEntries } from "./samples.js";
import {
  AIRLINES,
  airlineCodeForName,
  airlineNameForCode,
} from "./airlines.js";
import { parse as parseExif } from "../vendor/exifr.esm.mjs";
import { AIRCRAFT_TYPES } from "./catalog.js";
import {
  MAX_IMPORT_ENTRIES,
  MAX_UNZIPPED_BYTES,
  MAX_ZIP_BYTES,
  createBackupZip,
  extensionForMime,
  mimeForName,
  readBackupZip,
} from "./backup.js";
import {
  diag,
  logDialogClose,
  logDialogOpen,
  logDiagnosticsReady,
  setupDiagnosticsUI,
  trackDialog,
  trackFileInput,
} from "./diagnostics.js";

/* =========================================================
   AEROLOG · client
   Local vault: IndexedDB entries + binary photo Blobs.
   ========================================================= */

const PREFS = {
  view: "aerolog.view.v1",
  sort: "aerolog.sort.v1",
  timezone: "aerolog.exifTimezone.v1",
};

const MAX_BATCH = 20;
const DEFAULT_TIMEZONE = "+08:00";
const OFFSET_CHOICES = (() => {
  const values = new Set();
  for (let minutes = -12 * 60; minutes <= 14 * 60; minutes += 30) values.add(minutes);
  for (const minutes of [345, 525, 765]) values.add(minutes);
  return [...values].sort((a, b) => a - b);
})();
const EXIF_PICK = [
  "Make",
  "Model",
  "LensModel",
  "LensInfo",
  "DateTimeOriginal",
  "CreateDate",
  "DateTimeDigitized",
  "OffsetTimeOriginal",
  "OffsetTime",
  "FocalLength",
  "FocalLengthIn35mmFormat",
];

const DB_NAME = "aerolog-vault";
const DB_VERSION = 2;
const ENTRY_STORE = "entries";
const PHOTO_STORE = "photos";
const META_STORE = "meta";
const SAMPLE_VERSION = 3;
const TYPE_LIBRARY_META = "aircraftTypeLibrary";
const PHOTO_HYDRATION_BATCH = 4;

const CHART_COLORS = [
  "#d6ff66",
  "#ffca8f",
  "#7ddcff",
  "#c1a7ff",
  "#ff8f7e",
  "#93d9a6",
  "#7a866f",
];

const state = {
  entries: [],
  visible: [],
  query: "",
  spot: "",
  onlyLivery: false,
  sort: "newest",
  view: "grid",
  pageView: "archive",
  typeLibrary: [...AIRCRAFT_TYPES],
  archiveBytes: 0,
  archiveSerials: new Map(),
  airlineSuggestions: [],
  airlineActiveIndex: -1,
  editingId: null,
  pendingPhoto: "",
  pendingPhotoBlob: null,
  pendingPhotoSize: 0,
  pendingPhotoMime: "",
  formSpecialLivery: false,
  formDirty: false,
  formShotOffset: "",
  formShotTimezone: DEFAULT_TIMEZONE,
  formOffsetSource: "",
  shotAtTouched: false,
  lastExif: null,
  batch: {
    active: false,
    items: [],
    index: -1,
    processing: false,
    timezone: DEFAULT_TIMEZONE,
    progress: 0,
    warnings: null,
  },
  photoProcessing: false,
  saving: false,
  busy: false,
  backupMessage: "",
  detailId: null,
  detailList: [],
  detailIndex: 0,
  featureEntry: null,
  returnToDetailId: null,
  confirmResolver: null,
};

const ui = {};
let dbPromise = null;
const runtimePhotoUrls = new Set();
let photoHydrationGeneration = 0;
let photoHydrationTimer = 0;

const pwaState = {
  prompt: null,
  installed: false,
  ios: false,
  iosSafari: false,
  settled: false,
};
const storageProtection = {
  status: "checking",
  busy: false,
  supported: Boolean(
    navigator.storage &&
      typeof navigator.storage.persist === "function" &&
      typeof navigator.storage.persisted === "function",
  ),
};

/* ---------- Tiny helpers ---------- */

const $ = (id) => document.getElementById(id);
const pad = (value) => String(value).padStart(2, "0");

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value);
}

function cleanText(value, max = 400) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function uid() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function parseShotAt(value) {
  if (!value) return null;
  let date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    date = new Date(String(value).replace(" ", "T"));
  }
  return Number.isNaN(date.getTime()) ? null : date;
}

function dateParts(value) {
  const date = parseShotAt(value);
  if (!date) {
    return { full: "—", date: "—", short: "——", year: "----", time: "", iso: "" };
  }
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  return {
    full: `${year}.${month}.${day} · ${hour}:${minute}`,
    date: `${year}.${month}.${day}`,
    short: `${month}.${day}`,
    year: String(year),
    time: `${hour}:${minute}`,
    iso: `${year}-${month}-${day}T${hour}:${minute}`,
  };
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function localDatetimeValue(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

function normalizeShotAtValue(value) {
  const raw = String(value || "")
    .trim()
    .replace(/[/.]/g, "-")
    .replace(/\s+/g, "T");
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/.exec(raw);
  if (!match) return "";
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, hour, minute);
  if (
    Number.isNaN(date.getTime()) ||
    date.getFullYear() !== year ||
    date.getMonth() + 1 !== month ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    return "";
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}`;
}

function setShotAtValue(value) {
  const wall = normalizeShotAtValue(value) || normalizeShotAtValue(localDatetimeValue());
  ui.shotAt.value = wall.replace("T", " ");
  ui.shotAt.dataset.value = wall;
}

function readShotAtValue() {
  return (
    normalizeShotAtValue(ui.shotAt.value) ||
    normalizeShotAtValue(ui.shotAt.dataset.value) ||
    ""
  );
}

function formatOffset(minutes) {
  const sign = minutes >= 0 ? "+" : "-";
  const absolute = Math.abs(minutes);
  return `${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

function normalizeOffset(value) {
  if (typeof value !== "string") return "";
  const text = value.trim().toUpperCase();
  if (text === "Z") return "+00:00";
  const match = /^([+-])(\d{2}):?(\d{2})$/.exec(text);
  if (!match) return "";
  return `${match[1]}${match[2]}:${match[3]}`;
}

function zoneOffsetForWallTime(wallTime, timeZone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(wallTime || "");
  if (!match) return "";
  const [, year, month, day, hour, minute] = match.map(Number);
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone || "UTC",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const offsetAt = (timestamp) => {
    const parts = formatter.formatToParts(new Date(timestamp));
    const get = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
    const zoneHour = get("hour") === 24 ? 0 : get("hour");
    const asUtc = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      zoneHour,
      get("minute"),
      get("second"),
    );
    return Math.round((asUtc - timestamp) / 60_000);
  };
  try {
    const first = offsetAt(utcGuess);
    return formatOffset(offsetAt(utcGuess - first * 60_000));
  } catch {
    return "";
  }
}

function normalizeOffsetChoice(value) {
  const fixed = normalizeOffset(value);
  if (fixed) return fixed;
  if (typeof value === "string" && value.includes("/")) {
    return zoneOffsetForWallTime(localDatetimeValue(), value);
  }
  return "";
}

function timezoneLabel(value) {
  const offset = normalizeOffsetChoice(value) || DEFAULT_TIMEZONE;
  return `UTC${offset}`;
}

function populateTimezoneOptions() {
  if (!ui.exifTimezone) return;
  ui.exifTimezone.innerHTML = OFFSET_CHOICES.map((minutes) => {
    const offset = formatOffset(minutes);
    return `<option value="${offset}">UTC${offset}</option>`;
  }).join("");
}

function parseExifDate(value) {
  if (!value) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const wall = localDatetimeValue(value);
    return {
      wall,
      display: `${value.getFullYear()}.${pad(value.getMonth() + 1)}.${pad(
        value.getDate(),
      )} · ${pad(value.getHours())}:${pad(value.getMinutes())}`,
    };
  }
  const text = String(value).trim();
  const match = /^(\d{4})[:\-](\d{2})[:\-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(text);
  if (!match) return null;
  const [, year, month, day, hour, minute] = match;
  return {
    wall: `${year}-${month}-${day}T${hour}:${minute}`,
    display: `${year}.${month}.${day} · ${hour}:${minute}`,
  };
}

function exifText(value) {
  if (value === null || value === undefined) return "";
  if (Array.isArray(value)) return value.map(exifText).filter(Boolean).join(" ");
  return String(value).replace(/\0/g, "").trim();
}

function formatDevice(makeValue, modelValue) {
  const make = exifText(makeValue);
  const model = exifText(modelValue);
  if (!model) return make;
  if (!make) return model;
  const makeLower = make.toLowerCase();
  const modelLower = model.toLowerCase();
  if (modelLower.includes(makeLower.split(/\s+/)[0])) return model;
  const phoneBrand = /^(apple|xiaomi|redmi|vivo|oppo|honor)$/i.test(make);
  const phoneModel = /^(iphone|redmi|vivo|oppo|honor|pixel)/i.test(model);
  if (phoneBrand && phoneModel) return model;
  return `${make} ${model}`;
}

function formatLens(lensValue, focalValue, focal35Value) {
  const lens = exifText(lensValue);
  const focal = exifText(Array.isArray(focalValue) ? focalValue[0] : focalValue).replace(
    /[^\d.]/g,
    "",
  );
  const focal35 = exifText(
    Array.isArray(focal35Value) ? focal35Value[0] : focal35Value,
  ).replace(/[^\d.]/g, "");
  if (lens) {
    if (/mm/i.test(lens)) return lens;
    if (focal) return `${lens} · ${focal}mm`;
    return lens;
  }
  if (focal) return `${focal}mm`;
  if (focal35) return `${focal35}mm`;
  return "";
}

function normalizeExif(raw, timeZone) {
  const date = parseExifDate(
    raw?.DateTimeOriginal || raw?.CreateDate || raw?.DateTimeDigitized,
  );
  const exifOffset = date
    ? normalizeOffset(raw?.OffsetTimeOriginal || raw?.OffsetTime)
    : "";
  const selectedOffset = normalizeOffsetChoice(timeZone) || DEFAULT_TIMEZONE;
  const resolvedOffset = exifOffset || selectedOffset;
  const device = formatDevice(raw?.Make, raw?.Model);
  const lens = formatLens(raw?.LensModel || raw?.LensInfo, raw?.FocalLength, raw?.FocalLengthIn35mmFormat);
  const missing = [];
  if (!date) missing.push("拍摄时间");
  if (!device) missing.push("拍摄设备");
  if (!lens) missing.push("镜头信息");
  const zoneText = exifOffset
    ? `EXIF 时区 ${exifOffset}`
    : `按 UTC${selectedOffset} 解读`;
  return {
    ok: Boolean(date || device || lens),
    date,
    offset: resolvedOffset,
    offsetSource: exifOffset ? "exif" : "zone",
    timezone: exifOffset ? "" : selectedOffset,
    device,
    lens,
    missing,
    zoneText,
    summary: [date?.display, device, lens].filter(Boolean).join(" · "),
  };
}

async function readPhotoExif(file, timeZone) {
  try {
    const raw = await parseExif(file, {
      pick: EXIF_PICK,
      reviveValues: false,
      translateKeys: true,
      translateValues: false,
    });
    return normalizeExif(raw, timeZone);
  } catch {
    return normalizeExif(null, timeZone);
  }
}

function safePhoto(value) {
  if (typeof value !== "string") return "";
  const photo = value.trim();
  if (
    photo.startsWith("data:image/") ||
    photo.startsWith("blob:") ||
    photo.startsWith("idb:")
  ) {
    return photo;
  }
  if (photo.startsWith("./assets/")) return photo.slice(2);
  if (photo.startsWith("assets/")) return photo;
  // Older backups may still contain root-absolute demo asset URLs.
  if (photo.startsWith("/assets/")) return photo.slice(1);
  return "";
}

function airlineLabel(entry, { full = false } = {}) {
  const code = (entry?.airlineCode || airlineCodeForName(entry?.airline) || "").toUpperCase();
  const name = entry?.airline || airlineNameForCode(code);
  if (full) return [code, name].filter(Boolean).join(" · ");
  return code || name || "";
}

function liveryLabel(entry, { prefix = true } = {}) {
  if (!entry?.specialLivery) return "";
  if (!prefix) return entry.liveryName || "彩绘";
  return entry.liveryName ? `彩绘 · ${entry.liveryName}` : "彩绘";
}

function readPref(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* preference persistence is best-effort */
  }
}

function sanitizeEntry(input) {
  if (!input || typeof input !== "object") return null;
  const registration = cleanText(input.registration, 40).toUpperCase();
  const shotAt = cleanText(input.shotAt, 40);
  if (!registration || !shotAt) return null;
  const now = new Date().toISOString();
  const airline = cleanText(input.airline, 120);
  const airlineCode = (
    cleanText(input.airlineCode, 8) || airlineCodeForName(airline)
  ).toUpperCase();
  const liveryName = cleanText(input.liveryName, 120);
  const specialLivery = Boolean(input.specialLivery || liveryName);
  return {
    id: cleanText(input.id, 100) || uid(),
    registration,
    aircraftType: cleanText(input.aircraftType, 120),
    airline: airline || airlineNameForCode(airlineCode),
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
    photo: typeof input.photo === "string" ? input.photo : "",
    photoId: cleanText(input.photoId, 100),
    photoSize: Number.isFinite(Number(input.photoSize)) && Number(input.photoSize) > 0
      ? Math.round(Number(input.photoSize))
      : 0,
    photoMime: cleanText(input.photoMime, 80),
    demo: Boolean(input.demo),
    createdAt: cleanText(input.createdAt, 40) || now,
    updatedAt: cleanText(input.updatedAt, 40) || now,
  };
}

function sortEntries(entries, mode) {
  const list = [...entries];
  const time = (entry) => parseShotAt(entry.shotAt)?.getTime() || 0;
  if (mode === "oldest") {
    list.sort((a, b) => time(a) - time(b) || a.registration.localeCompare(b.registration));
  } else if (mode === "registration") {
    list.sort(
      (a, b) =>
        a.registration.localeCompare(b.registration, "en", { numeric: true }) ||
        time(b) - time(a),
    );
  } else if (mode === "recently-added") {
    list.sort(
      (a, b) =>
        (parseShotAt(b.updatedAt)?.getTime() || 0) -
          (parseShotAt(a.updatedAt)?.getTime() || 0) || time(b) - time(a),
    );
  } else {
    list.sort(
      (a, b) =>
        time(b) - time(a) ||
        (parseShotAt(b.createdAt)?.getTime() || 0) -
          (parseShotAt(a.createdAt)?.getTime() || 0),
    );
  }
  return list;
}

function byteSizeOf(entries) {
  try {
    const bytes = new Blob([JSON.stringify(entries)]).size;
    const photos = entries.reduce((sum, entry) => sum + (Number(entry.photoSize) || 0), 0);
    return bytes + photos;
  } catch {
    return 0;
  }
}

function buildArchiveSerials(entries = state.entries) {
  const ordered = [...entries].sort(
    (a, b) =>
      (parseShotAt(a.shotAt)?.getTime() || 0) -
        (parseShotAt(b.shotAt)?.getTime() || 0) ||
      (parseShotAt(a.createdAt)?.getTime() || 0) -
        (parseShotAt(b.createdAt)?.getTime() || 0) ||
      a.id.localeCompare(b.id),
  );
  return new Map(ordered.map((entry, index) => [entry.id, index + 1]));
}

function refreshArchiveSerials() {
  state.archiveSerials = buildArchiveSerials(state.entries);
}

function addArchiveBytes(entries) {
  const list = Array.isArray(entries) ? entries : [entries];
  for (const entry of list) {
    if (entry) state.archiveBytes += byteSizeOf([entry]);
  }
}

function replaceArchiveBytes(previous, next) {
  if (previous) state.archiveBytes -= byteSizeOf([previous]);
  if (next) state.archiveBytes += byteSizeOf([next]);
  if (state.archiveBytes < 0) state.archiveBytes = 0;
}

function refreshArchiveMetrics() {
  state.archiveBytes = byteSizeOf(state.entries);
  refreshArchiveSerials();
}

function normalizeTypeLibrary(list) {
  const result = [];
  const seen = new Set();
  for (const item of Array.isArray(list) ? list : []) {
    const value = cleanText(typeof item === "string" ? item : "", 120);
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

async function loadTypeLibrary() {
  const stored = await idbGetMeta(TYPE_LIBRARY_META);
  return Array.isArray(stored)
    ? normalizeTypeLibrary(stored)
    : normalizeTypeLibrary([
        ...AIRCRAFT_TYPES,
        ...state.entries.map((entry) => entry.aircraftType),
      ]);
}

async function saveTypeLibrary() {
  await idbSetMeta(TYPE_LIBRARY_META, [...state.typeLibrary]);
}

function typeUsage(type) {
  const key = cleanText(type, 120).toLowerCase();
  return state.entries.filter(
    (entry) => cleanText(entry.aircraftType, 120).toLowerCase() === key,
  );
}

function renderTypeLibrary() {
  if (!ui.typeLibraryList) return;
  const total = state.typeLibrary.length;
  ui.typeLibraryCount.textContent = pad(total);
  ui.typeLibraryEmpty.hidden = total > 0;
  ui.typeLibraryList.innerHTML = state.typeLibrary
    .map((type) => {
      const used = typeUsage(type).length;
      return `<li class="type-library-row">
        <span class="type-library-name">${escapeHtml(type)}</span>
        <span class="type-library-usage${used ? " is-used" : ""}">${
          used ? `${used} 条档案` : "未使用"
        }</span>
        <button class="type-library-delete" type="button" data-type-delete="${escapeAttr(
          type,
        )}" aria-label="删除机型 ${escapeAttr(type)}" title="删除词条">
          <svg class="icon"><use href="#i-trash" /></svg>
        </button>
      </li>`;
    })
    .join("");
}

function openTypeLibrary() {
  renderTypeLibrary();
  ui.typeLibraryInput.value = "";
  ui.typeLibraryError.textContent = "";
  openDialog(ui.typeLibraryDialog);
  requestAnimationFrame(() => ui.typeLibraryDialog.focus({ preventScroll: true }));
}

async function addTypeLibraryEntry(event) {
  event.preventDefault();
  const value = cleanText(ui.typeLibraryInput.value, 120);
  if (!value) {
    ui.typeLibraryError.textContent = "请输入机型名称。";
    ui.typeLibraryInput.focus();
    return;
  }
  if (state.typeLibrary.some((item) => item.toLowerCase() === value.toLowerCase())) {
    ui.typeLibraryError.textContent = "机型库中已有这个机型。";
    ui.typeLibraryInput.focus();
    ui.typeLibraryInput.select();
    return;
  }
  const next = [...state.typeLibrary, value];
  try {
    const previous = state.typeLibrary;
    state.typeLibrary = next;
    await saveTypeLibrary();
    renderTypeLibrary();
    ui.typeLibraryInput.value = "";
    ui.typeLibraryError.textContent = "";
    showToast(`已添加机型 ${value}`, "success");
  } catch (error) {
    state.typeLibrary = state.typeLibrary.filter((item) => item !== value);
    ui.typeLibraryError.textContent = "保存机型库失败，请检查浏览器存储空间后重试。";
    console.error(error);
  }
}

async function requestDeleteTypeLibraryEntry(type) {
  const current = state.typeLibrary.find(
    (item) => item.toLowerCase() === String(type || "").toLowerCase(),
  );
  if (!current) return;
  const used = typeUsage(current);
  const examples = used
    .slice(0, 8)
    .map((entry) => {
      const registration = entry.registration || "未填写注册号";
      const date = String(entry.shotAt || "").slice(0, 10);
      return date ? `${registration}（${date}）` : registration;
    })
    .join("、");
  const message = used.length
    ? `有 ${used.length} 条档案正在使用这个机型：${examples}${
        used.length > 8 ? ` 等 ${used.length} 条` : ""
      }。\n删除只影响机型填写建议，不会修改或删除这些档案，也不会删除照片。已保存的档案仍会显示「${current}」，之后仍可手动填写。\n确认删除这个机型词条吗？`
    : `「${current}」目前没有被任何档案使用。删除后，它将不再出现在机型建议中，之后仍可手动填写。\n确认删除这个机型词条吗？`;
  const ok = await confirmAction({
    title: used.length ? "删除正在使用的机型？" : "删除机型词条？",
    message,
    confirmLabel: "删除词条",
    danger: true,
  });
  if (!ok) return;
  try {
    await saveTypeLibraryFrom(state.typeLibrary.filter((item) => item !== current));
    renderTypeLibrary();
    showToast(`已删除机型 ${current}`, "success");
  } catch (error) {
    ui.typeLibraryError.textContent = "删除机型失败，请检查浏览器存储空间后重试。";
    console.error(error);
  }
}

async function saveTypeLibraryFrom(next) {
  await idbSetMeta(TYPE_LIBRARY_META, [...next]);
  state.typeLibrary = next;
}



/* ---------- IndexedDB local vault ---------- */

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("当前浏览器不支持本地档案存储，请换用现代浏览器。"));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ENTRY_STORE)) {
        const store = db.createObjectStore(ENTRY_STORE, { keyPath: "id" });
        store.createIndex("shotAt", "shotAt", { unique: false });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE);
      }
      if (!db.objectStoreNames.contains(PHOTO_STORE)) {
        db.createObjectStore(PHOTO_STORE);
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () =>
      reject(new Error("无法打开本地数据库，请检查浏览器存储权限。"));
    request.onblocked = () =>
      reject(new Error("本地数据库被其他窗口占用，请关闭其他页面后重试。"));
  });
  return dbPromise;
}

function makeRuntimePhotoUrl(blob) {
  const url = URL.createObjectURL(blob);
  runtimePhotoUrls.add(url);
  return url;
}

function releaseRuntimePhotoUrls() {
  for (const url of runtimePhotoUrls) URL.revokeObjectURL(url);
  runtimePhotoUrls.clear();
}

function releaseRuntimePhotoUrl(url) {
  if (!url || !url.startsWith("blob:") || !runtimePhotoUrls.has(url)) return;
  URL.revokeObjectURL(url);
  runtimePhotoUrls.delete(url);
}

function stopPhotoHydration() {
  photoHydrationGeneration += 1;
  if (photoHydrationTimer) {
    clearTimeout(photoHydrationTimer);
    photoHydrationTimer = 0;
  }
}

function updateLoadedPhotoUI(entry) {
  const photo = safePhoto(entry?.photo);
  if (!photo) return;
  const card = [...ui.archiveGrid.querySelectorAll(".aircraft-card")].find(
    (element) => element.dataset.id === entry.id,
  );
  if (card) {
    const media = card.querySelector(".card-media");
    let image = media.querySelector("img");
    if (!image) {
      image = document.createElement("img");
      image.loading = "lazy";
      image.decoding = "async";
      media.insertBefore(image, media.querySelector(".card-tags"));
    }
    if (image.getAttribute("src") !== photo) image.src = photo;
    image.alt = `${entry.registration} ${entry.aircraftType || ""}`.trim();
  }
  if (state.featureEntry?.id === entry.id) {
    if (ui.featureImage.getAttribute("src") !== photo) ui.featureImage.src = photo;
    ui.featureImage.alt = `${entry.registration} ${entry.aircraftType || ""}`.trim();
    ui.featureImage.hidden = false;
    ui.featurePlaceholder.hidden = true;
  }
  if (state.detailId === entry.id && state.detailList[state.detailIndex]?.id === entry.id) {
    if (ui.detailImage.getAttribute("src") !== photo) ui.detailImage.src = photo;
    if (ui.detailPhotoBg.getAttribute("src") !== photo) ui.detailPhotoBg.src = photo;
    ui.detailImage.alt = `${entry.registration} ${entry.aircraftType || ""}`.trim();
    ui.detailImage.hidden = false;
    ui.detailPhotoBg.hidden = false;
    ui.detailPhotoEmpty.hidden = true;
  }
}

async function hydratePhotoEntry(entry, generation) {
  if (!entry?.photoId || safePhoto(entry.photo)) return;
  const before = byteSizeOf([entry]);
  let record = null;
  try {
    record = await idbPhotoGet(entry.photoId);
  } catch {
    return;
  }
  if (generation !== photoHydrationGeneration) return;
  if (!state.entries.some((item) => item.id === entry.id && item.photoId === entry.photoId)) {
    return;
  }
  if (!record?.blob?.size) {
    entry.photoSize = 0;
    return;
  }
  entry.photo = makeRuntimePhotoUrl(record.blob);
  entry.photoSize = Number(record.size) || record.blob.size || entry.photoSize;
  entry.photoMime = record.mime || record.blob.type || entry.photoMime;
  state.archiveBytes = Math.max(0, state.archiveBytes + byteSizeOf([entry]) - before);
  updateLoadedPhotoUI(entry);
}

function startPhotoHydration() {
  stopPhotoHydration();
  const generation = photoHydrationGeneration;
  const ordered = sortEntries(state.entries, "newest").filter(
    (entry) => entry.photoId && !safePhoto(entry.photo),
  );
  if (!ordered.length) return;
  let index = 0;
  const step = async () => {
    if (generation !== photoHydrationGeneration) return;
    const batch = ordered.slice(index, index + PHOTO_HYDRATION_BATCH);
    index += batch.length;
    await Promise.all(
      batch.map((entry) =>
        hydratePhotoEntry(entry, generation).catch(() => {
          /* keep the metadata available if one photo fails to load */
        }),
      ),
    );
    if (generation !== photoHydrationGeneration) return;
    renderDataPanel();
    if (index < ordered.length) {
      photoHydrationTimer = window.setTimeout(step, 24);
    } else {
      photoHydrationTimer = 0;
    }
  };
  photoHydrationTimer = window.setTimeout(step, 0);
}

function dataUrlToBlob(dataUrl) {
  const [header, encoded] = String(dataUrl).split(",");
  const mime = header.match(/^data:([^;]+)/)?.[1] || "image/jpeg";
  const binary = atob(encoded || "");
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function storageEntry(entry) {
  const photo = entry.photoId
    ? `idb:${entry.photoId}`
    : safePhoto(entry.photo).startsWith("blob:")
      ? ""
      : safePhoto(entry.photo);
  return {
    ...entry,
    photo,
    photoId: entry.photoId || "",
    photoSize: Number(entry.photoSize) || 0,
    photoMime: entry.photoMime || "",
  };
}

async function idbPhotoGet(id) {
  if (!id) return null;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, "readonly");
    const request = tx.objectStore(PHOTO_STORE).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("读取本地照片失败"));
  });
}

async function idbPhotoPut(record) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, "readwrite");
    tx.objectStore(PHOTO_STORE).put(record, record.id);
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error || new Error("保存本地照片失败"));
    tx.onabort = () => reject(tx.error || new Error("保存本地照片被中止"));
  });
}

async function idbPhotoDelete(id) {
  if (!id) return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, "readwrite");
    tx.objectStore(PHOTO_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("清理本地照片失败"));
  });
}

async function idbPhotoGetAll() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(PHOTO_STORE, "readonly");
    const request = tx.objectStore(PHOTO_STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error("读取本地照片失败"));
  });
}

async function hydrateLocalEntry(raw) {
  const entry = sanitizeEntry(raw);
  if (!entry) return null;
  if (entry.photoId) {
    const record = await idbPhotoGet(entry.photoId);
    if (record?.blob) {
      entry.photo = makeRuntimePhotoUrl(record.blob);
      entry.photoSize = record.size || record.blob.size || entry.photoSize;
      entry.photoMime = record.mime || record.blob.type || entry.photoMime;
    } else {
      entry.photo = "";
      entry.photoSize = 0;
    }
  } else if (entry.photo.startsWith("idb:")) {
    entry.photoId = entry.photo.slice(4);
    entry.photo = "";
    return hydrateLocalEntry(entry);
  }
  return entry;
}

async function hydrateLocalEntries(rawEntries) {
  const out = [];
  for (const raw of rawEntries) {
    const entry = await hydrateLocalEntry(raw);
    if (entry) out.push(entry);
  }
  return out;
}

function metadataEntry(raw) {
  const entry = sanitizeEntry(raw);
  if (!entry) return null;
  if (entry.photo.startsWith("idb:")) {
    entry.photoId = entry.photoId || entry.photo.slice(4);
    entry.photo = "";
  }
  return entry;
}

async function idbGetAll() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readonly");
    const request = tx.objectStore(ENTRY_STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error("读取本地档案失败"));
  });
}

async function idbPut(entry) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readwrite");
    tx.objectStore(ENTRY_STORE).put(storageEntry(entry));
    tx.oncomplete = () => resolve(entry);
    tx.onerror = () => reject(tx.error || new Error("写入本地档案失败"));
    tx.onabort = () => reject(tx.error || new Error("写入本地档案被中止"));
  });
}

async function idbDelete(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readwrite");
    tx.objectStore(ENTRY_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("删除本地档案失败"));
  });
}

async function idbDeleteEntry(entry) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([ENTRY_STORE, PHOTO_STORE], "readwrite");
    tx.objectStore(ENTRY_STORE).delete(entry.id);
    if (entry.photoId) tx.objectStore(PHOTO_STORE).delete(entry.photoId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("删除本地档案失败"));
    tx.onabort = () => reject(tx.error || new Error("删除本地档案被中止"));
  });
}

async function idbClear() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([ENTRY_STORE, PHOTO_STORE], "readwrite");
    tx.objectStore(ENTRY_STORE).clear();
    tx.objectStore(PHOTO_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("清空本地档案失败"));
  });
}

async function idbReplaceAll(entries) {
  const db = await openDb();
  const existing = await idbGetAll();
  const oldPhotoIds = existing.map((entry) => entry.photoId).filter(Boolean);
  const newPhotoIds = new Set(entries.map((entry) => entry.photoId).filter(Boolean));
  return new Promise((resolve, reject) => {
    const tx = db.transaction([ENTRY_STORE, PHOTO_STORE], "readwrite");
    const store = tx.objectStore(ENTRY_STORE);
    store.clear();
    for (const entry of entries) store.put(storageEntry(entry));
    const photos = tx.objectStore(PHOTO_STORE);
    for (const id of oldPhotoIds) {
      if (!newPhotoIds.has(id)) photos.delete(id);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("写入本地档案失败"));
    tx.onabort = () => reject(tx.error || new Error("写入本地档案被中止"));
  });
}

async function idbGetMeta(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readonly");
    const request = tx.objectStore(META_STORE).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("读取本地设置失败"));
  });
}

async function idbSetMeta(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("写入本地设置失败"));
  });
}

async function localList() {
  let entries = await idbGetAll();
  const seeded = await idbGetMeta("seeded");
  if (!seeded) {
    if (!entries.length) {
      entries = freshDemoEntries();
      await idbReplaceAll(entries);
    }
    await idbSetMeta("seeded", true);
    await idbSetMeta("sampleVersion", SAMPLE_VERSION);
  } else {
    const sampleVersion = Number(await idbGetMeta("sampleVersion")) || 0;
    if (sampleVersion < SAMPLE_VERSION) {
      // Replace old demo records (and their old artwork) without touching
      // records the owner added themselves.
      if (entries.some((entry) => entry.demo)) {
        entries = [
          ...entries.filter((entry) => !entry.demo),
          ...freshDemoEntries(),
        ];
        await idbReplaceAll(entries);
      }
      await idbSetMeta("sampleVersion", SAMPLE_VERSION);
    }
  }
  let migrated = false;
  for (const entry of entries) {
    if (
      typeof entry.photo === "string" &&
      entry.photo.startsWith("data:image/") &&
      !entry.photoId
    ) {
      try {
        const blob = dataUrlToBlob(entry.photo);
        const photoId = uid();
        await idbPhotoPut({
          id: photoId,
          blob,
          mime: blob.type || "image/jpeg",
          size: blob.size,
        });
        await idbPut({
          ...entry,
          photoId,
          photoSize: blob.size,
          photoMime: blob.type || "image/jpeg",
        });
        migrated = true;
      } catch {
        /* preserve the entry even if an old embedded photo cannot be decoded */
      }
    }
  }
  if (migrated) entries = await idbGetAll();
  return entries.map(metadataEntry).filter(Boolean);
}

async function localRaw() {
  return (await idbGetAll()).map(sanitizeEntry).filter(Boolean);
}

function friendlyStorageError(error) {
  if (error?.name === "QuotaExceededError") {
    return new Error("本地空间不足。请导出备份，或减少照片数量后重试。");
  }
  return error instanceof Error ? error : new Error(String(error));
}

/* ---------- PWA install and persistent storage ---------- */

function isStandaloneDisplay() {
  return Boolean(
    window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true,
  );
}

function isIosDevice() {
  return (
    /iphone|ipad|ipod/i.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function isIosSafari() {
  return (
    isIosDevice() &&
    /safari/i.test(navigator.userAgent) &&
    !/crios|fxios|edgios|chrome|android/i.test(navigator.userAgent)
  );
}

function syncInstallUI() {
  if (!ui.installPreference) return;
  pwaState.installed = isStandaloneDisplay();
  let status = "checking";
  let text = "正在检查安装条件…";
  let action = "";

  if (pwaState.installed) {
    status = "installed";
    text = "正在以独立应用运行，可从主屏幕直接打开。";
  } else if (pwaState.prompt) {
    status = "ready";
    text = "安装到主屏幕，像应用一样打开；离线也能查看已加载的档案。";
    action = "安装应用";
  } else if (pwaState.ios) {
    status = "ios";
    text = pwaState.iosSafari
      ? "点击右侧按钮查看步骤：用 Safari 的「分享」→「添加到主屏幕」。"
      : "请用 Safari 打开本页，再用「分享」→「添加到主屏幕」。";
    action = "查看步骤";
  } else if (pwaState.settled) {
    status = "menu";
    text = "如果浏览器菜单中有「安装应用」或「添加到主屏幕」，可将 AEROLOG 保存为应用。";
  }

  ui.installPreference.dataset.state = status;
  ui.installStatusText.textContent = text;
  ui.installAppBtn.hidden = !action;
  ui.installAppDialogBtn.hidden = !action;
  if (action) {
    ui.installAppDialogBtn.textContent = action;
    ui.installAppBtn.setAttribute(
      "aria-label",
      action === "查看步骤" ? "查看安装步骤" : "安装 AEROLOG 应用",
    );
  }
}

async function handleInstallApp() {
  if (pwaState.installed) {
    showToast("AEROLOG 正在以独立应用运行", "success");
    return;
  }
  if (pwaState.prompt) {
    const prompt = pwaState.prompt;
    pwaState.prompt = null;
    syncInstallUI();
    try {
      prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === "accepted") showToast("正在安装 AEROLOG…", "success");
      else showToast("已取消安装");
    } catch {
      showToast("未能打开安装提示，请从浏览器菜单安装", "error");
    }
    syncInstallUI();
    return;
  }
  if (pwaState.ios) {
    const steps = pwaState.iosSafari
      ? "点击 Safari 底部（iPad 顶部）的「分享」按钮，然后选择「添加到主屏幕」，最后点「添加」。安装后可从主屏幕像独立应用一样打开 AEROLOG。"
      : "请先用 Safari 打开本页，再点击「分享」→「添加到主屏幕」。安装后可从主屏幕像独立应用一样打开 AEROLOG。";
    showNotice("安装 AEROLOG 到主屏幕", steps);
    return;
  }
  showNotice(
    "安装 AEROLOG",
    "请打开浏览器的菜单，选择「安装应用」或「添加到主屏幕 / 创建快捷方式」。在 Android Chrome 中通常位于右上角菜单；桌面 Chrome / Edge 中也可在地址栏右侧找到安装图标。",
  );
}

function syncPersistUI() {
  if (!ui.persistPreference) return;
  const current = storageProtection.busy ? "requesting" : storageProtection.status;
  const copy = {
    checking: {
      state: "checking",
      badge: "检查中",
      text: "正在检查浏览器的存储保护…",
      action: "",
    },
    requesting: {
      state: "checking",
      badge: "申请中",
      text: "正在向浏览器申请持久化存储…",
      action: "",
    },
    granted: {
      state: "granted",
      badge: "已保护",
      text: "浏览器已承诺优先保留 AEROLOG 的本地数据。清除站点数据仍会删除档案，请保留 ZIP 备份。",
      action: "",
    },
    denied: {
      state: "denied",
      badge: "未保护",
      text: "浏览器暂未授予持久化保护，清理数据或存储紧张时档案可能被删除。可稍后再次申请，并请定期导出 ZIP 备份。",
      action: "再次申请",
    },
    unsupported: {
      state: "unsupported",
      badge: "不可用",
      text: "当前浏览器或访问方式不支持持久化申请。仍可安装为应用，并请定期导出 ZIP 备份。",
      action: "",
    },
    error: {
      state: "error",
      badge: "未确认",
      text: "申请时遇到问题。你仍可导出 ZIP 备份，然后重试。",
      action: "重试",
    },
  }[current] || null;

  if (!copy) return;
  ui.persistPreference.dataset.state = copy.state;
  ui.persistBadge.textContent = copy.badge;
  ui.persistStatusText.textContent = copy.text;
  ui.persistBtn.hidden = !copy.action;
  ui.persistBtn.disabled = storageProtection.busy;
  if (copy.action) ui.persistBtn.textContent = copy.action;
}

async function requestPersistentStorage({ announce = false } = {}) {
  if (storageProtection.busy) return storageProtection.status;
  if (!storageProtection.supported || !window.isSecureContext) {
    storageProtection.status = "unsupported";
    syncPersistUI();
    syncStorageUI();
    return storageProtection.status;
  }
  storageProtection.busy = true;
  storageProtection.status = "requesting";
  syncPersistUI();
  try {
    let granted = await navigator.storage.persisted();
    if (!granted) granted = await navigator.storage.persist();
    storageProtection.status = granted ? "granted" : "denied";
    if (announce) {
      showToast(
        granted ? "已获得持久化存储保护" : "浏览器暂未授予持久化存储",
        granted ? "success" : "info",
      );
    }
  } catch {
    storageProtection.status = "error";
    if (announce) showToast("无法申请持久化存储，请定期导出 ZIP 备份", "error");
  } finally {
    storageProtection.busy = false;
    syncPersistUI();
    syncStorageUI();
  }
  return storageProtection.status;
}

async function registerAppServiceWorker() {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return;
  try {
    const registration = await navigator.serviceWorker.register("./sw.js", { scope: "./" });
    registration.update?.().catch(() => {});
  } catch (error) {
    console.warn("AEROLOG service worker registration failed", error);
  }
}

function setupPwa() {
  if (!storageProtection.supported || !window.isSecureContext) {
    storageProtection.status = "unsupported";
  }
  pwaState.installed = isStandaloneDisplay();
  pwaState.ios = isIosDevice();
  pwaState.iosSafari = isIosSafari();
  syncInstallUI();
  syncPersistUI();

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    pwaState.prompt = event;
    pwaState.settled = true;
    syncInstallUI();
  });
  window.addEventListener("appinstalled", () => {
    pwaState.installed = true;
    pwaState.prompt = null;
    pwaState.settled = true;
    syncInstallUI();
    showToast("AEROLOG 已安装到设备", "success");
    void requestPersistentStorage({ announce: false });
  });
  window.matchMedia?.("(display-mode: standalone)").addEventListener?.("change", () => {
    pwaState.installed = isStandaloneDisplay();
    syncInstallUI();
  });
  window.setTimeout(() => {
    pwaState.settled = true;
    syncInstallUI();
  }, 1800);

  const run = () => {
    void registerAppServiceWorker();
  };
  if (document.readyState === "complete") window.setTimeout(run, 500);
  else window.addEventListener("load", () => window.setTimeout(run, 500), { once: true });
}

function runLaunchAction() {
  const params = new URLSearchParams(location.search);
  const action = params.get("action");
  if (!action) return;
  params.delete("action");
  const query = params.toString();
  history.replaceState(
    null,
    "",
    `${location.pathname}${query ? `?${query}` : ""}${location.hash}`,
  );
  if (action === "new") openEntryDialog();
  else if (action === "data") openDataDialog();
}

/* ---------- Boot ---------- */

async function init() {
  setupDiagnosticsUI();
  cacheDom();
  bindEvents();
  setupPwa();
  populateTimezoneOptions();
  ui.exifTimezone.value = DEFAULT_TIMEZONE;
  setupComboFields();
  setupDatePicker();

  state.view = readPref(PREFS.view) === "list" ? "list" : "grid";
  state.sort = ["newest", "oldest", "registration", "recently-added"].includes(
    readPref(PREFS.sort),
  )
    ? readPref(PREFS.sort)
    : "newest";
  ui.sortSelect.value = state.sort;
  applyView();

  try {
    state.entries = await localList();
  } catch (error) {
    state.entries = [];
    showToast(error.message || "读取档案失败", "error");
  }
  try {
    state.typeLibrary = await loadTypeLibrary();
  } catch {
    state.typeLibrary = normalizeTypeLibrary(AIRCRAFT_TYPES);
  }
  refreshArchiveMetrics();

  syncStorageUI();
  renderAll();
  switchView(location.hash === "#stats" ? "stats" : "archive", { scroll: false });
  document.body.classList.add("is-ready");
  startPhotoHydration();
  runLaunchAction();
  void requestPersistentStorage({ announce: false });
  logDiagnosticsReady({
    entries: state.entries.length,
    view: state.pageView,
    route: location.pathname + location.search + location.hash,
  });
}

function cacheDom() {
  ui.navCount = $("navCount");
  ui.archiveView = $("archiveView");
  ui.statsView = $("statsView");
  ui.statsTotal = $("statsTotal");
  ui.statsAirportCount = $("statsAirportCount");
  ui.statsSpotCount = $("statsSpotCount");
  ui.statsAirlineCount = $("statsAirlineCount");
  ui.airportChartMeta = $("airportChartMeta");
  ui.spotChartMeta = $("spotChartMeta");
  ui.airportDonut = $("airportDonut");
  ui.spotDonut = $("spotDonut");
  ui.airportLegend = $("airportLegend");
  ui.spotLegend = $("spotLegend");
  ui.statsAirlineDonut = $("airlineDonut");
  ui.statsAirlineLegend = $("airlineLegend");
  ui.airlineChartMeta = $("airlineChartMeta");
  ui.storagePill = $("storagePill");
  ui.storageDot = $("storageDot");
  ui.storagePillText = $("storagePillText");
  ui.statCount = $("statCount");
  ui.statRegs = $("statRegs");
  ui.statSpots = $("statSpots");
  ui.statDevices = $("statDevices");
  ui.featureCard = $("featureCard");
  ui.featureImage = $("featureImage");
  ui.featurePlaceholder = $("featurePlaceholder");
  ui.featurePlaceholderText = $("featurePlaceholderText");
  ui.featureIndex = $("featureIndex");
  ui.featureReg = $("featureReg");
  ui.featureType = $("featureType");
  ui.featureSpot = $("featureSpot");
  ui.featureDate = $("featureDate");
  ui.heroImport = $("heroImport");
  ui.archiveGrid = $("archiveGrid");
  ui.resultCount = $("resultCount");
  ui.searchInput = $("searchInput");
  ui.spotFilter = $("spotFilter");
  ui.sortSelect = $("sortSelect");
  ui.resetFilters = $("resetFilters");
  ui.liveryFilterBtn = $("liveryFilterBtn");
  ui.liveryFilterCount = $("liveryFilterCount");
  ui.demoNotice = $("demoNotice");
  ui.demoNoticeText = $("demoNoticeText");
  ui.clearDemoBtn = $("clearDemoBtn");
  ui.emptyState = $("emptyState");
  ui.emptyTitle = $("emptyTitle");
  ui.emptyCopy = $("emptyCopy");
  ui.emptyActions = ui.emptyState.querySelector(".empty-actions");
  ui.gridViewBtn = $("gridViewBtn");
  ui.listViewBtn = $("listViewBtn");
  ui.footerStorage = $("footerStorage");

  ui.entryDialog = $("entryDialog");
  ui.entryForm = $("entryForm");
  ui.entryEyebrow = $("entryEyebrow");
  ui.entryDialogTitle = $("entryDialogTitle");
  ui.registration = $("registration");
  ui.registrationError = $("registrationError");
  ui.aircraftType = $("aircraftType");
  ui.aircraftTypeSuggest = $("aircraftTypeSuggest");
  ui.aircraftTypeSuggestList = $("aircraftTypeSuggestList");
  ui.airlineField = $("airlineField");
  ui.airlineCode = $("airlineCode");
  ui.airlineNameHint = $("airlineNameHint");
  ui.airlineSuggest = $("airlineSuggest");
  ui.airlineSuggestList = $("airlineSuggestList");
  ui.liveryChoiceButtons = [...ui.entryDialog.querySelectorAll("[data-livery-choice]")];
  ui.liveryNameField = $("liveryNameField");
  ui.liveryName = $("liveryName");
  ui.liveryNameSuggest = $("liveryNameSuggest");
  ui.liveryNameSuggestList = $("liveryNameSuggestList");
  ui.shotAt = $("shotAt");
  ui.shotAtError = $("shotAtError");
  ui.shotAtHint = $("shotAtHint");
  ui.shotAtPicker = $("shotAtPicker");
  ui.shotAtPickerBtn = $("shotAtPickerBtn");
  ui.shotAtMonth = $("shotAtMonth");
  ui.shotAtDays = $("shotAtDays");
  ui.shotAtPrev = $("shotAtPrev");
  ui.shotAtNext = $("shotAtNext");
  ui.shotAtHour = $("shotAtHour");
  ui.shotAtMinute = $("shotAtMinute");
  ui.shotAtNow = $("shotAtNow");
  ui.shotAtApply = $("shotAtApply");
  ui.shotAtCancel = $("shotAtCancel");
  ui.airport = $("airport");
  ui.airportSuggest = $("airportSuggest");
  ui.airportSuggestList = $("airportSuggestList");
  ui.spotField = $("spot");
  ui.spotSuggest = $("spotSuggest");
  ui.spotSuggestList = $("spotSuggestList");
  ui.device = $("device");
  ui.deviceSuggest = $("deviceSuggest");
  ui.deviceSuggestList = $("deviceSuggestList");
  ui.lens = $("lens");
  ui.notes = $("notes");
  ui.photoDrop = $("photoDrop");
  ui.photoInput = $("photoInput");
  ui.photoPreview = $("photoPreview");
  ui.photoPlaceholder = $("photoPlaceholder");
  ui.photoLoading = $("photoLoading");
  ui.photoChange = $("photoChange");
  ui.photoFileInfo = $("photoFileInfo");
  ui.photoTools = ui.photoFileInfo.closest(".photo-tools");
  ui.photoTip = ui.photoDrop.closest(".photo-panel").querySelector(".photo-tip");
  ui.removePhoto = $("removePhoto");
  ui.batchPhotoInput = $("batchPhotoInput");
  ui.batchLaunch = $("batchLaunch");
  ui.batchImportBtn = $("batchImportBtn");
  ui.exifTimezone = $("exifTimezone");
  ui.batchBar = $("batchBar");
  ui.batchPrev = $("batchPrev");
  ui.batchNext = $("batchNext");
  ui.batchPosition = $("batchPosition");
  ui.batchBarHint = $("batchBarHint");
  ui.batchGlobal = $("batchGlobal");
  ui.batchThumbs = $("batchThumbs");
  ui.batchGlobalCount = $("batchGlobalCount");
  ui.batchGlobalPanel = $("batchGlobalPanel");
  ui.batchAirport = $("batchAirport");
  ui.batchAirportSuggest = $("batchAirportSuggest");
  ui.batchAirportSuggestList = $("batchAirportSuggestList");
  ui.batchSpot = $("batchSpot");
  ui.batchSpotSuggest = $("batchSpotSuggest");
  ui.batchSpotSuggestList = $("batchSpotSuggestList");
  ui.batchDevice = $("batchDevice");
  ui.batchDeviceSuggest = $("batchDeviceSuggest");
  ui.batchDeviceSuggestList = $("batchDeviceSuggestList");
  ui.batchAirportHint = $("batchAirportHint");
  ui.batchSpotHint = $("batchSpotHint");
  ui.batchDeviceHint = $("batchDeviceHint");
  ui.batchOverview = $("batchOverview");
  ui.entryFormGrid = $("entryFormGrid");
  ui.exifBanner = $("exifBanner");
  ui.saveEntryBtn = $("saveEntryBtn");
  ui.saveEntryText = $("saveEntryText");
  ui.formStorageText = $("formStorageText");
  ui.formStorageDot = $("formStorageDot");
  ui.formScroll = ui.entryDialog.querySelector(".form-scroll");

  ui.detailDialog = $("detailDialog");
  ui.detailImage = $("detailImage");
  ui.detailPhotoBg = $("detailPhotoBg");
  ui.detailPhotoEmpty = $("detailPhotoEmpty");
  ui.detailPhotoEmptyText = $("detailPhotoEmptyText");
  ui.detailPhotoNo = $("detailPhotoNo");
  ui.detailReg = $("detailReg");
  ui.detailType = $("detailType");
  ui.detailAirline = $("detailAirline");
  ui.detailLivery = $("detailLivery");
  ui.detailLiveryText = $("detailLiveryText");
  ui.detailDate = $("detailDate");
  ui.detailSpot = $("detailSpot");
  ui.detailDevice = $("detailDevice");
  ui.detailLens = $("detailLens");
  ui.detailNotes = $("detailNotes");
  ui.detailDemo = $("detailDemo");
  ui.detailPosition = $("detailPosition");
  ui.detailPhotoLabel = ui.detailDialog.querySelector(".detail-photo-label");
  ui.detailScroll = ui.detailDialog.querySelector(".detail-scroll");
  ui.prevEntryBtn = $("prevEntryBtn");
  ui.nextEntryBtn = $("nextEntryBtn");
  ui.editEntryBtn = $("editEntryBtn");
  ui.deleteEntryBtn = $("deleteEntryBtn");
  ui.detailClose = ui.detailDialog.querySelector(".detail-close");

  ui.dataDialog = $("dataDialog");
  ui.dataEntryCount = $("dataEntryCount");
  ui.dataPhotoCount = $("dataPhotoCount");
  ui.dataSize = $("dataSize");
  ui.exportBtn = $("exportBtn");
  ui.exportRangeBtn = $("exportRangeBtn");
  ui.exportJsonBtn = $("exportJsonBtn");
  ui.importBtn = $("importBtn");
  ui.refreshDataBtn = $("refreshDataBtn");
  ui.removeDemoBtn = $("removeDemoBtn");
  ui.clearAllBtn = $("clearAllBtn");
  ui.backupProgress = $("backupProgress");
  ui.backupProgressText = $("backupProgressText");
  ui.exportRangeDialog = $("exportRangeDialog");
  ui.exportRangeFrom = $("exportRangeFrom");
  ui.exportRangeTo = $("exportRangeTo");
  ui.exportRangeError = $("exportRangeError");
  ui.exportRangeCancel = $("exportRangeCancel");
  ui.exportRangeConfirm = $("exportRangeConfirm");
  ui.typeLibraryDialog = $("typeLibraryDialog");
  ui.typeLibraryBtn = $("typeLibraryBtn");
  ui.typeLibraryForm = $("typeLibraryForm");
  ui.typeLibraryInput = $("typeLibraryInput");
  ui.typeLibraryError = $("typeLibraryError");
  ui.typeLibraryCount = $("typeLibraryCount");
  ui.typeLibraryList = $("typeLibraryList");
  ui.typeLibraryEmpty = $("typeLibraryEmpty");
  ui.installAppBtn = $("installAppBtn");
  ui.installPreference = $("installPreference");
  ui.installStatusText = $("installStatusText");
  ui.installAppDialogBtn = $("installAppDialogBtn");
  ui.persistPreference = $("persistPreference");
  ui.persistBadge = $("persistBadge");
  ui.persistStatusText = $("persistStatusText");
  ui.persistBtn = $("persistBtn");

  ui.confirmDialog = $("confirmDialog");
  ui.confirmTitle = $("confirmTitle");
  ui.confirmMessage = $("confirmMessage");
  ui.confirmCancel = $("confirmCancel");
  ui.confirmOk = $("confirmOk");
  ui.noticeDialog = $("noticeDialog");
  ui.noticeTitle = $("noticeTitle");
  ui.noticeMessage = $("noticeMessage");
  ui.noticeOk = $("noticeOk");

  ui.toasts = $("toasts");
}

/* ---------- Rendering ---------- */

function syncStorageUI() {
  document.body.dataset.mode = "local";
  ui.storagePillText.textContent = "本地存储";
  const protection =
    storageProtection.status === "granted"
      ? "持久化保护已开启"
      : storageProtection.status === "denied"
        ? "持久化保护未获授予"
        : storageProtection.status === "unsupported"
          ? "浏览器未提供持久化保护"
          : "";
  ui.storagePill.title = `档案与照片保存在此浏览器${protection ? ` · ${protection}` : ""}；可导出 ZIP 备份`;
  ui.formStorageText.textContent = "本地浏览器";
  ui.footerStorage.textContent = "LOCAL ARCHIVE";
}

function renderAll() {
  syncStorageUI();
  refreshArchiveSerials();
  renderStats();
  renderHero();
  renderFilterOptions();
  renderCollection();
  renderDataPanel();
  renderStatsView();
}

function renderStats() {
  const total = state.entries.length;
  const registrations = new Set(
    state.entries.map((entry) => entry.registration.toUpperCase()).filter(Boolean),
  );
  const spots = new Set(state.entries.map((entry) => entry.spot).filter(Boolean));
  const devices = new Set(state.entries.map((entry) => entry.device).filter(Boolean));
  ui.statCount.textContent = pad(total);
  ui.statRegs.textContent = pad(registrations.size);
  ui.statSpots.textContent = pad(spots.size);
  ui.statDevices.textContent = pad(devices.size);
  ui.navCount.textContent = pad(total);
}

function renderHero() {
  const latest = sortEntries(state.entries, "newest")[0] || null;
  state.featureEntry = latest;
  if (!latest) {
    ui.featureImage.hidden = true;
    ui.featureImage.removeAttribute("src");
    ui.featureImage.alt = "";
    ui.featurePlaceholder.hidden = false;
    ui.featurePlaceholderText.textContent = "等待第一条记录";
    ui.featureIndex.textContent = "00 / 00";
    ui.featureReg.textContent = "————";
    ui.featureType.textContent = "还没有档案";
    ui.featureSpot.textContent = "点击记录你的第一架飞机";
    ui.featureDate.textContent = "——";
    ui.featureCard.setAttribute("aria-label", "记录第一架飞机");
    return;
  }

  const photo = safePhoto(latest.photo);
  const serial = state.archiveSerials.get(latest.id) || 1;
  const typeLine = [
    latest.aircraftType,
    airlineLabel(latest),
    latest.specialLivery ? "彩绘" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const location = [latest.airport, latest.spot].filter(Boolean).join(" · ");
  const date = dateParts(latest.shotAt);
  ui.featureIndex.textContent = `${pad(serial)} / ${pad(state.entries.length)}`;
  ui.featureReg.textContent = latest.registration;
  ui.featureType.textContent = typeLine || "未填写机型与航司";
  ui.featureSpot.textContent = location || "未记录机位";
  ui.featureDate.textContent = date.date;
  ui.featureCard.setAttribute(
    "aria-label",
    `查看最近记录：${latest.registration} ${latest.aircraftType || ""}`.trim(),
  );
  if (photo) {
    if (ui.featureImage.getAttribute("src") !== photo) {
      ui.featureImage.src = photo;
    }
    ui.featureImage.alt = `${latest.registration} ${latest.aircraftType || ""}`.trim();
    ui.featureImage.hidden = false;
    ui.featurePlaceholder.hidden = true;
  } else {
    ui.featureImage.hidden = true;
    ui.featureImage.removeAttribute("src");
    ui.featureImage.alt = "";
    ui.featurePlaceholder.hidden = false;
    ui.featurePlaceholderText.textContent = latest.photoId
      ? "照片载入中…"
      : "这条档案还没有照片";
  }
}

function renderFilterOptions() {
  const counts = new Map();
  for (const entry of state.entries) {
    if (!entry.spot) continue;
    counts.set(entry.spot, (counts.get(entry.spot) || 0) + 1);
  }
  const values = [...counts.entries()].sort((a, b) =>
    a[0].localeCompare(b[0], "zh-CN", { numeric: true }),
  );
  if (state.spot && !counts.has(state.spot)) state.spot = "";
  ui.spotFilter.innerHTML =
    `<option value="">全部机位${state.entries.length ? `（${state.entries.length}）` : ""}</option>` +
    values
      .map(
        ([spot, count]) =>
          `<option value="${escapeAttr(spot)}">${escapeHtml(spot)}（${count}）</option>`,
      )
      .join("");
  ui.spotFilter.value = state.spot;
}

function computeVisible() {
  const terms = state.query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const filtered = state.entries.filter((entry) => {
    if (state.spot && entry.spot !== state.spot) return false;
    if (state.onlyLivery && !entry.specialLivery) return false;
    if (!terms.length) return true;
    const haystack = [
      entry.registration,
      entry.aircraftType,
      entry.airline,
      entry.airlineCode,
      entry.airport,
      entry.spot,
      entry.device,
      entry.lens,
      entry.notes,
      entry.specialLivery ? "彩绘" : "",
      entry.liveryName,
      entry.shotAt,
      dateParts(entry.shotAt).full,
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
  return sortEntries(filtered, state.sort);
}

function updateLiveryFilterUI() {
  const liveryTotal = state.entries.filter((entry) => entry.specialLivery).length;
  ui.liveryFilterCount.textContent = String(liveryTotal);
  ui.liveryFilterBtn.classList.toggle("is-active", state.onlyLivery);
  ui.liveryFilterBtn.setAttribute("aria-pressed", String(state.onlyLivery));
  ui.liveryFilterBtn.title = state.onlyLivery
    ? "取消彩绘筛选"
    : `只看彩绘涂装（${liveryTotal} 条）`;
}

function renderCollection() {
  const visible = computeVisible();
  state.visible = visible;
  const filtering = Boolean(state.query || state.spot || state.onlyLivery);
  updateLiveryFilterUI();
  ui.resultCount.textContent = pad(visible.length);
  ui.resetFilters.hidden = !filtering;
  const demoTotal = state.entries.filter((entry) => entry.demo).length;
  ui.demoNotice.hidden = !(visible.length > 0 && demoTotal > 0);
  if (demoTotal > 0) {
    ui.demoNoticeText.textContent = `当前包含 ${demoTotal} 条示例记录，用来展示预览与筛选效果。`;
  }

  if (!visible.length) {
    ui.archiveGrid.hidden = true;
    ui.archiveGrid.innerHTML = "";
    ui.emptyState.hidden = false;
    if (state.entries.length) {
      ui.emptyTitle.textContent = "没有找到匹配的档案";
      ui.emptyCopy.textContent = "换个关键词，或者清除筛选再试一次。";
      ui.emptyActions.innerHTML = `
        <button class="btn btn-primary" id="emptyResetFilters" type="button">
          <svg class="icon"><use href="#i-refresh" /></svg> 清除筛选
        </button>
        <button class="btn btn-ghost" type="button" data-add>
          <svg class="icon"><use href="#i-plus" /></svg> 记录新飞机
        </button>`;
    } else {
      ui.emptyTitle.textContent = "档案还是空的";
      ui.emptyCopy.textContent = "下一次抬头的时候，把那一刻留下来。";
      ui.emptyActions.innerHTML = `
        <button class="btn btn-primary" type="button" data-add>
          <svg class="icon"><use href="#i-plus" /></svg> 记录第一架飞机
        </button>
        <label class="btn btn-ghost file-target" id="emptyImport">
          <input
            class="file-overlay-input import-file-input"
            type="file"
            accept=".zip,.json,application/zip,application/json"
            aria-label="导入备份"
          />
          <svg class="icon"><use href="#i-upload" /></svg> 导入备份
        </label>`;
    }
  } else {
    ui.emptyState.hidden = true;
    ui.archiveGrid.hidden = false;
    ui.archiveGrid.innerHTML = visible.map(cardMarkup).join("");
  }
  ui.emptyActions
    .querySelectorAll(".import-file-input")
    .forEach((input) => trackFileInput("backup", input));
}

function cardMarkup(entry, index) {
  const photo = safePhoto(entry.photo);
  const date = dateParts(entry.shotAt);
  const type = entry.aircraftType || "未填写机型";
  const airline = airlineLabel(entry, { full: true }) || "未填写航司";
  const liverySuffix = entry.specialLivery
    ? ` <span class="card-livery">· ${escapeHtml(entry.liveryName || "彩绘")}</span>`
    : "";
  const spot = entry.spot || entry.airport || "未记录机位";
  const device = entry.device || "未记录设备";
  const demoTag = entry.demo ? '<span class="tag tag-demo">示例</span>' : "";
  const liveryTag = entry.specialLivery
    ? '<span class="tag tag-livery"><svg class="icon"><use href="#i-spark" /></svg>彩绘</span>'
    : "";
  const image = photo
    ? `<img src="${escapeAttr(photo)}" alt="${escapeAttr(
        `${entry.registration} ${entry.aircraftType || ""}`.trim(),
      )}" loading="lazy" decoding="async" />`
    : "";
  return `
    <article class="aircraft-card" data-id="${escapeAttr(entry.id)}" style="--delay:${
      Math.min(index, 9) * 35
    }ms">
      <button class="card-hit" type="button" aria-label="预览 ${escapeAttr(
        entry.registration,
      )} ${escapeAttr(type)}${entry.specialLivery ? " 彩绘" : ""}">
        <span class="card-media">
          <span class="card-fallback" aria-hidden="true">
            <svg viewBox="0 0 24 24"><use href="#i-plane" /></svg>
          </span>
          ${image}
          <span class="card-tags">${liveryTag}${demoTag}</span>
          <span class="card-reg">${escapeHtml(entry.registration)}</span>
          <span class="card-arrow"><svg class="icon"><use href="#i-arrow" /></svg></span>
        </span>
        <span class="card-body">
          <span class="card-head">
            <span class="card-title">
              <span class="card-type">${escapeHtml(type)}</span>
              <span class="card-airline">${escapeHtml(airline)}${liverySuffix}</span>
            </span>
            <span class="card-date">${date.short}<small>${date.year}</small></span>
          </span>
          <span class="card-meta">
            <span class="meta-item" title="${escapeAttr(spot)}">
              <svg class="icon"><use href="#i-pin" /></svg><span>${escapeHtml(spot)}</span>
            </span>
            <span class="meta-item" title="${escapeAttr(device)}">
              <svg class="icon"><use href="#i-camera" /></svg><span>${escapeHtml(device)}</span>
            </span>
          </span>
        </span>
      </button>
    </article>`;
}

function applyView() {
  const list = state.view === "list";
  ui.archiveGrid?.classList.toggle("is-list", list);
  ui.gridViewBtn?.classList.toggle("is-active", !list);
  ui.listViewBtn?.classList.toggle("is-active", list);
  ui.gridViewBtn?.setAttribute("aria-pressed", String(!list));
  ui.listViewBtn?.setAttribute("aria-pressed", String(list));
}

function setView(view) {
  state.view = view === "list" ? "list" : "grid";
  writePref(PREFS.view, state.view);
  applyView();
}

/* ---------- Data panel rendering ---------- */

function renderDataPanel() {
  const total = state.entries.length;
  const photos = state.entries.filter(
    (entry) => Boolean(safePhoto(entry.photo)) || Boolean(entry.photoId),
  ).length;
  const demos = state.entries.filter((entry) => entry.demo).length;
  const bytes = state.archiveBytes;
  ui.dataEntryCount.textContent = String(total);
  ui.dataPhotoCount.textContent = String(photos);
  ui.dataSize.textContent = formatBytes(bytes);
  ui.removeDemoBtn.disabled = state.busy || demos === 0;
  ui.clearAllBtn.disabled = state.busy || total === 0;
  ui.refreshDataBtn.disabled = state.busy;
  ui.exportBtn.disabled = state.busy || total === 0;
  ui.exportRangeBtn.disabled = state.busy || total === 0;
  ui.exportJsonBtn.disabled = state.busy || total === 0;
  ui.importBtn.setAttribute("aria-disabled", String(state.busy));
  const importInput = ui.importBtn.querySelector("input[type='file']");
  if (importInput) importInput.disabled = state.busy;
  ui.backupProgress.hidden = !state.busy || !state.backupMessage;
  ui.backupProgressText.textContent = state.backupMessage;
}

/* ---------- Flight distribution ---------- */

function formatPercent(value) {
  if (!Number.isFinite(value)) return "0%";
  const rounded = Math.round(value * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

function distributionFor(entries, field) {
  const counts = new Map();
  for (const entry of entries) {
    const value = cleanText(entry[field], 160) || "未填写";
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  const sorted = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN", { numeric: true }),
  );
  const total = entries.length;
  const unique = sorted.filter(([name]) => name !== "未填写").length;
  let items = sorted;
  if (sorted.length > 7) {
    const rest = sorted.slice(6);
    items = sorted.slice(0, 6);
    items.push([
      `其他（${rest.length} 项）`,
      rest.reduce((sum, [, count]) => sum + count, 0),
    ]);
  }
  return {
    total,
    unique,
    items: items.map(([name, count], index) => ({
      name,
      count,
      percent: total ? (count / total) * 100 : 0,
      color: CHART_COLORS[index % CHART_COLORS.length],
    })),
  };
}

function airlineDistribution(entries) {
  const known = new Map();
  let unknown = 0;
  for (const entry of entries) {
    const code = cleanText(entry.airlineCode, 8).toUpperCase();
    const name = code ? airlineNameForCode(code) : "";
    if (code && name) {
      known.set(code, (known.get(code) || 0) + 1);
    } else {
      unknown += 1;
    }
  }
  const sorted = [...known.entries()].sort(
    (a, b) =>
      b[1] - a[1] ||
      a[0].localeCompare(b[0], "en", { numeric: true }),
  );
  const top = sorted.slice(0, 6);
  const hiddenCount = sorted.slice(6).reduce((sum, [, count]) => sum + count, 0);
  const others = unknown + hiddenCount;
  const total = entries.length;
  const items = top.map(([code, count], index) => ({
    name: `${code} · ${airlineNameForCode(code)}`,
    count,
    percent: total ? (count / total) * 100 : 0,
    color: CHART_COLORS[index % CHART_COLORS.length],
  }));
  if (others) {
    items.push({
      name: "其他（Others）",
      count: others,
      percent: total ? (others / total) * 100 : 0,
      color: "#8d9789",
    });
  }
  return {
    total,
    unique: sorted.length,
    knownCount: known.size,
    otherCount: others,
    items,
  };
}

function donutMarkup(distribution) {
  const radius = 80;
  const circumference = 2 * Math.PI * radius;
  let offset = 0;
  const gap = distribution.items.length > 1 ? 3 : 0;
  const segments = distribution.items
    .map((item) => {
      const length = (item.count / distribution.total) * circumference;
      const visible = Math.max(0, length - gap);
      const dash = `${visible.toFixed(2)} ${(circumference - visible).toFixed(2)}`;
      const circle = `<circle class="donut-segment" cx="110" cy="110" r="${radius}" stroke="${item.color}" stroke-dasharray="${dash}" stroke-dashoffset="${(-offset).toFixed(
        2,
      )}" />`;
      offset += length;
      return circle;
    })
    .join("");
  const description = distribution.items
    .map((item) => `${item.name} ${formatPercent(item.percent)}`)
    .join("，");
  return `<div class="donut-shell">
    <svg viewBox="0 0 220 220" role="img" aria-label="${escapeAttr(
      description || "暂无数据",
    )}">
      <circle class="donut-track" cx="110" cy="110" r="${radius}" />
      <g transform="rotate(-90 110 110)">${segments}</g>
    </svg>
    <div class="donut-center">
      <strong>${distribution.total}</strong>
      <span>架次</span>
    </div>
  </div>`;
}

function legendMarkup(distribution) {
  if (!distribution.total || !distribution.items.length) {
    return '<li class="legend-empty">还没有可统计的数据</li>';
  }
  return distribution.items
    .map(
      (item) => `<li class="legend-item">
        <span class="legend-dot" style="--legend-color:${item.color}"></span>
        <span class="legend-name" title="${escapeAttr(item.name)}">${escapeHtml(item.name)}</span>
        <span class="legend-value">${item.count}<small>${formatPercent(item.percent)}</small></span>
      </li>`,
    )
    .join("");
}

function renderDistributionChart(donut, legend, meta, distribution, label) {
  donut.innerHTML = donutMarkup(distribution);
  legend.innerHTML = legendMarkup(distribution);
  meta.textContent = distribution.total ? `${distribution.unique} 个${label}` : "暂无数据";
}

function renderStatsView() {
  if (!ui.statsView) return;
  const airports = distributionFor(state.entries, "airport");
  const spots = distributionFor(state.entries, "spot");
  const airlines = airlineDistribution(state.entries);
  ui.statsTotal.textContent = pad(state.entries.length);
  ui.statsAirportCount.textContent = pad(airports.unique);
  ui.statsSpotCount.textContent = pad(spots.unique);
  ui.statsAirlineCount.textContent = pad(airlines.unique);
  renderDistributionChart(
    ui.airportDonut,
    ui.airportLegend,
    ui.airportChartMeta,
    airports,
    "机场",
  );
  renderDistributionChart(ui.spotDonut, ui.spotLegend, ui.spotChartMeta, spots, "机位");
  renderDistributionChart(
    ui.statsAirlineDonut,
    ui.statsAirlineLegend,
    ui.airlineChartMeta,
    airlines,
    "航司",
  );
  if (ui.airlineChartMeta && airlines.otherCount) {
    ui.airlineChartMeta.textContent = `${airlines.unique} 个航司 · 含其他`;
  }
}

function switchView(view, { scroll = true } = {}) {
  const target = view === "stats" ? "stats" : "archive";
  state.pageView = target;
  ui.archiveView.hidden = target !== "archive";
  ui.statsView.hidden = target !== "stats";
  for (const element of document.querySelectorAll("[data-view]")) {
    const active = element.dataset.view === target;
    element.classList.toggle("is-active", active);
    if (active) element.setAttribute("aria-current", "page");
    else element.removeAttribute("aria-current");
  }
  document.body.dataset.view = target;
  document.title =
    target === "stats"
      ? "统计 · AEROLOG 航迹"
      : "AEROLOG 航迹 · 飞行影像档案";
  if (target === "stats") renderStatsView();
  if (scroll) {
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
  }
}

/* ---------- Dialogs and overlays ---------- */

function openDialog(dialog) {
  if (!dialog || dialog.open) return;
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
  syncBodyLock();
  logDialogOpen(dialog);
}

function closeDialog(dialog, reason = "") {
  if (!dialog?.open) return;
  logDialogClose(dialog, reason);
  dialog.close();
  syncBodyLock();
}

function syncBodyLock() {
  const anyOpen = [...document.querySelectorAll("dialog[open]")].length > 0;
  document.body.classList.toggle("modal-open", anyOpen);
}

function showToast(message, type = "info") {
  if (!ui.toasts) return;
  const toast = document.createElement("div");
  toast.className = `toast${type === "error" ? " is-error" : ""}${
    type === "success" ? " is-success" : ""
  }`;
  const icon = type === "error" ? "i-alert" : type === "success" ? "i-check" : "i-spark";
  toast.innerHTML = `<svg class="icon"><use href="#${icon}" /></svg><span></span>`;
  toast.querySelector("span").textContent = message;
  ui.toasts.append(toast);
  try {
    if (!ui.toasts.matches(":popover-open")) ui.toasts.showPopover();
  } catch {
    /* popover is a progressive enhancement */
  }
  while (ui.toasts.children.length > 3) ui.toasts.firstElementChild.remove();
  setTimeout(() => {
    toast.classList.add("is-leaving");
    setTimeout(() => {
      toast.remove();
      try {
        if (!ui.toasts.children.length) ui.toasts.hidePopover();
      } catch {
        /* noop */
      }
    }, 260);
  }, 3800);
}

function confirmAction({
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  danger = true,
}) {
  if (state.confirmResolver) {
    state.confirmResolver(false);
    state.confirmResolver = null;
  }
  ui.confirmTitle.textContent = title;
  ui.confirmMessage.textContent = message;
  ui.confirmOk.textContent = confirmLabel;
  ui.confirmCancel.textContent = cancelLabel;
  ui.confirmOk.className = danger ? "btn btn-danger" : "btn btn-primary";
  openDialog(ui.confirmDialog);
  setTimeout(() => ui.confirmCancel.focus(), 40);
  return new Promise((resolve) => {
    state.confirmResolver = resolve;
  });
}

function resolveConfirm(value) {
  if (!state.confirmResolver) return;
  const resolve = state.confirmResolver;
  state.confirmResolver = null;
  ui.confirmDialog.close();
  syncBodyLock();
  resolve(value);
}

function showNotice(title, message) {
  ui.noticeTitle.textContent = title;
  ui.noticeMessage.textContent = message;
  if (!ui.noticeDialog.open) openDialog(ui.noticeDialog);
  setTimeout(() => ui.noticeOk.focus(), 40);
}

function closeNotice() {
  if (!ui.noticeDialog?.open) return;
  ui.noticeDialog.close();
  syncBodyLock();
}

/* ---------- Entry dialog ---------- */

function clearFormErrors() {
  ui.registration.removeAttribute("aria-invalid");
  ui.shotAt.removeAttribute("aria-invalid");
  ui.registrationError.textContent = "";
  ui.shotAtError.textContent = "";
}

function setFormError(field, errorElement, message) {
  field.setAttribute("aria-invalid", "true");
  errorElement.textContent = message;
}

function renderPhotoState(info = "") {
  const hasPhoto = Boolean(state.pendingPhoto);
  const photoLocked = state.batch.active || state.photoProcessing;
  ui.photoInput.disabled = photoLocked;
  ui.photoInput.classList.toggle("is-locked", photoLocked);
  ui.photoDrop.classList.toggle("is-locked", photoLocked);
  ui.photoPreview.hidden = !hasPhoto;
  ui.photoPlaceholder.hidden = hasPhoto;
  ui.photoDrop.classList.toggle("has-photo", hasPhoto);
  ui.photoChange.hidden = !hasPhoto;
  ui.removePhoto.hidden = !hasPhoto;
  if (hasPhoto) {
    ui.photoPreview.src = state.pendingPhoto;
  } else {
    ui.photoPreview.removeAttribute("src");
  }
  ui.photoFileInfo.textContent = hasPhoto
    ? info || (state.pendingPhotoBlob ? "已选择照片" : "现有照片")
    : "未选择照片";
}

function updateAirlineHint(matchCount = 0) {
  const code = ui.airlineCode.value.trim().toUpperCase();
  const knownName =
    airlineNameForCode(code) ||
    state.entries.find((entry) => entry.airlineCode === code)?.airline ||
    "";
  ui.airlineNameHint.textContent = !code
    ? "输入 IATA 代码，例如 MU"
    : knownName ||
      (matchCount > 0
        ? `匹配 ${matchCount} 个航司，请从下方选择`
        : "未收录该代码，将直接显示代码");
  ui.airlineNameHint.classList.toggle("is-known", Boolean(knownName || matchCount));
}

function airlineCatalog() {
  const catalog = new Map(
    AIRLINES.map((airline) => [airline.code, { code: airline.code, name: airline.name, cargo: Boolean(airline.cargo) }]),
  );
  for (const entry of state.entries) {
    const code = (entry.airlineCode || airlineCodeForName(entry.airline) || "").toUpperCase();
    if (code && !catalog.has(code)) {
      catalog.set(code, { code, name: entry.airline || "", cargo: false });
    }
  }
  return [...catalog.values()].sort((a, b) =>
    a.code.localeCompare(b.code, "en", { numeric: true }),
  );
}

function hideAirlineSuggestions() {
  state.airlineSuggestions = [];
  state.airlineActiveIndex = -1;
  ui.airlineSuggest.hidden = true;
  ui.airlineCode.setAttribute("aria-expanded", "false");
  ui.airlineCode.removeAttribute("aria-activedescendant");
}

function renderAirlineSuggestions() {
  const query = ui.airlineCode.value.trim().toLowerCase();
  if (!query) {
    hideAirlineSuggestions();
    updateAirlineHint();
    return;
  }
  const matches = airlineCatalog()
    .filter(
      (airline) =>
        airline.code.toLowerCase().startsWith(query) ||
        airline.name.toLowerCase().includes(query),
    )
    .sort((a, b) => {
      const aPrefix = a.code.toLowerCase().startsWith(query) ? 0 : 1;
      const bPrefix = b.code.toLowerCase().startsWith(query) ? 0 : 1;
      return aPrefix - bPrefix || a.code.localeCompare(b.code, "en", { numeric: true });
    })
    .slice(0, 30);

  state.airlineSuggestions = matches;
  state.airlineActiveIndex = -1;
  updateAirlineHint(matches.length);
  if (!matches.length) {
    hideAirlineSuggestions();
    return;
  }
  ui.airlineSuggestList.innerHTML = matches
    .map(
      (airline, index) =>
        `<button class="airline-suggestion" type="button" role="option" tabindex="-1" id="airline-option-${index}" aria-selected="false" data-airline-code="${escapeAttr(
          airline.code,
        )}">
          <span class="airline-suggestion-code">${escapeHtml(airline.code)}</span>
          <span class="airline-suggestion-name">${escapeHtml(airline.name || "未收录航司")}</span>
          ${airline.cargo ? '<span class="airline-suggestion-tag">货运</span>' : ""}
        </button>`,
    )
    .join("");
  ui.airlineSuggest.hidden = false;
  ui.airlineCode.setAttribute("aria-expanded", "true");
  ui.airlineCode.removeAttribute("aria-activedescendant");
  requestAnimationFrame(() => {
    if (!ui.airlineSuggest.hidden) {
      ui.airlineSuggest.scrollIntoView({ block: "nearest" });
    }
  });
}

function setAirlineActiveIndex(index) {
  const options = [...ui.airlineSuggestList.querySelectorAll(".airline-suggestion")];
  if (!options.length) return;
  const next = ((index % options.length) + options.length) % options.length;
  state.airlineActiveIndex = next;
  options.forEach((option, optionIndex) => {
    const active = optionIndex === next;
    option.classList.toggle("is-active", active);
    option.setAttribute("aria-selected", String(active));
  });
  ui.airlineCode.setAttribute("aria-activedescendant", options[next].id);
  options[next].scrollIntoView({ block: "nearest" });
}

function selectAirlineSuggestion(code) {
  ui.airlineCode.value = code.toUpperCase();
  updateAirlineHint();
  markFormDirty();
  ui.airlineCode.focus({ preventScroll: true });
  hideAirlineSuggestions();
}

const comboState = {
  configs: [],
  openConfig: null,
  activeIndex: -1,
};

const COMBO_DEFS = [
  {
    key: "aircraftType",
    input: "aircraftType",
    panel: "aircraftTypeSuggest",
    list: "aircraftTypeSuggestList",
    managedOnly: true,
    entryKey: "aircraftType",
  },
  {
    key: "airport",
    input: "airport",
    panel: "airportSuggest",
    list: "airportSuggestList",
    entryKey: "airport",
  },
  {
    key: "spot",
    input: "spotField",
    panel: "spotSuggest",
    list: "spotSuggestList",
    entryKey: "spot",
  },
  {
    key: "device",
    input: "device",
    panel: "deviceSuggest",
    list: "deviceSuggestList",
    entryKey: "device",
  },
  {
    key: "liveryName",
    input: "liveryName",
    panel: "liveryNameSuggest",
    list: "liveryNameSuggestList",
    entryKey: "liveryName",
  },
  {
    key: "batchAirport",
    input: "batchAirport",
    panel: "batchAirportSuggest",
    list: "batchAirportSuggestList",
    entryKey: "airport",
  },
  {
    key: "batchSpot",
    input: "batchSpot",
    panel: "batchSpotSuggest",
    list: "batchSpotSuggestList",
    entryKey: "spot",
  },
  {
    key: "batchDevice",
    input: "batchDevice",
    panel: "batchDeviceSuggest",
    list: "batchDeviceSuggestList",
    entryKey: "device",
  },
];

function comboValues(config) {
  if (config.key === "aircraftType") {
    return [...new Set(state.typeLibrary)];
  }
  const fromEntries = state.entries
    .map((entry) => cleanText(entry[config.entryKey], 160))
    .filter(Boolean);
  return [...new Set([...(config.values || []), ...fromEntries])];
}

function comboMatches(config) {
  const query = config.input.value.trim().toLowerCase();
  const values = comboValues(config);
  const matches = query
    ? values.filter((value) => value.toLowerCase().includes(query))
    : values;
  return matches
    .slice()
    .sort((a, b) => {
      if (query) {
        const aPrefix = a.toLowerCase().startsWith(query) ? 0 : 1;
        const bPrefix = b.toLowerCase().startsWith(query) ? 0 : 1;
        if (aPrefix !== bPrefix) return aPrefix - bPrefix;
      }
      return a.localeCompare(b, "zh-CN", { numeric: true });
    })
    .slice(0, 60);
}

function hideCombo(config) {
  config.panel.hidden = true;
  config.input.setAttribute("aria-expanded", "false");
  config.input.removeAttribute("aria-activedescendant");
  if (comboState.openConfig === config) {
    comboState.openConfig = null;
    comboState.activeIndex = -1;
  }
}

function hideAllCombos() {
  for (const config of comboState.configs) hideCombo(config);
}

function renderCombo(config) {
  if (comboState.openConfig && comboState.openConfig !== config) {
    hideCombo(comboState.openConfig);
  }
  const matches = comboMatches(config);
  comboState.openConfig = config;
  comboState.activeIndex = -1;

  if (!matches.length) {
    hideCombo(config);
    return;
  }

  config.list.innerHTML = matches
    .map(
      (value, index) =>
        `<button class="combo-suggestion" type="button" role="option" tabindex="-1" id="combo-${config.key}-${index}" aria-selected="false" data-combo-value="${escapeAttr(
          value,
        )}"><span class="combo-suggestion-value">${escapeHtml(value)}</span></button>`,
    )
    .join("");
  config.panel.hidden = false;
  config.input.setAttribute("aria-expanded", "true");
  config.input.removeAttribute("aria-activedescendant");
  if (window.innerWidth <= 760) {
    window.setTimeout(() => {
      if (!config.panel.hidden) config.panel.scrollIntoView({ block: "nearest" });
    }, 80);
  }
}

function setComboActive(config, index) {
  const options = [...config.list.querySelectorAll(".combo-suggestion")];
  if (!options.length) return;
  const next = ((index % options.length) + options.length) % options.length;
  comboState.activeIndex = next;
  options.forEach((option, optionIndex) => {
    const active = optionIndex === next;
    option.classList.toggle("is-active", active);
    option.setAttribute("aria-selected", String(active));
  });
  config.input.setAttribute("aria-activedescendant", options[next].id);
  options[next].scrollIntoView({ block: "nearest" });
}

function selectComboValue(config, value) {
  config.suppressOpen = true;
  config.input.value = value;
  config.input.dispatchEvent(new Event("input", { bubbles: true }));
  hideCombo(config);
  config.input.focus({ preventScroll: true });
  markFormDirty();
  window.setTimeout(() => {
    config.suppressOpen = false;
    hideCombo(config);
  }, 0);
}

function bindCombo(config) {
  config.input.removeAttribute("list");
  config.input.setAttribute("role", "combobox");
  config.input.setAttribute("aria-autocomplete", "list");
  config.input.setAttribute("aria-haspopup", "listbox");
  config.input.setAttribute("aria-controls", config.list.id);
  config.input.setAttribute("aria-expanded", "false");
  config.input.setAttribute("autocomplete", "off");
  config.input.addEventListener("focus", () => {
    if (datePickerState.open) closeDatePicker();
    if (!config.suppressOpen) renderCombo(config);
  });
  config.input.addEventListener("click", () => {
    if (datePickerState.open) closeDatePicker();
    if (!config.suppressOpen) renderCombo(config);
  });
  config.input.addEventListener("input", () => {
    if (datePickerState.open) closeDatePicker();
    if (!config.suppressOpen) renderCombo(config);
  });
  config.input.addEventListener("blur", () => {
    window.setTimeout(() => {
      if (!config.panel.contains(document.activeElement)) hideCombo(config);
    }, 140);
  });
  config.input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (config.panel.hidden) {
        renderCombo(config);
        if (!config.panel.hidden) setComboActive(config, event.key === "ArrowUp" ? -1 : 0);
      } else {
        setComboActive(
          config,
          comboState.activeIndex + (event.key === "ArrowDown" ? 1 : -1),
        );
      }
      return;
    }
    if (event.key === "Enter" && !config.panel.hidden) {
      event.preventDefault();
      const options = [...config.list.querySelectorAll(".combo-suggestion")];
      const active = comboState.activeIndex;
      if (active >= 0 && options[active]) {
        selectComboValue(config, options[active].dataset.comboValue);
      } else {
        hideCombo(config);
      }
      return;
    }
    if (event.key === "Escape" && !config.panel.hidden) {
      event.preventDefault();
      hideCombo(config);
    }
  });
  config.list.addEventListener("click", (event) => {
    const option = event.target.closest("[data-combo-value]");
    if (!option) return;
    selectComboValue(config, option.dataset.comboValue);
  });
}

function setupComboFields() {
  comboState.configs = COMBO_DEFS.map((definition) => ({
    ...definition,
    input: ui[definition.input],
    panel: ui[definition.panel],
    list: ui[definition.list],
  })).filter((config) => config.input && config.panel && config.list);
  comboState.configs.forEach(bindCombo);
}

const datePickerState = {
  open: false,
  viewYear: 0,
  viewMonth: 0,
  date: "",
  hour: 0,
  minute: 0,
};

function renderDatePicker() {
  const { viewYear, viewMonth, date, hour, minute } = datePickerState;
  ui.shotAtMonth.textContent = `${viewYear} 年 ${viewMonth + 1} 月`;
  ui.shotAtHour.value = pad(hour);
  ui.shotAtMinute.value = pad(minute);

  const firstDay = new Date(viewYear, viewMonth, 1);
  const leading = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
  const today = localDatetimeValue().slice(0, 10);
  const cells = [];
  for (let index = 0; index < leading; index += 1) {
    cells.push('<span class="datetime-day is-empty"></span>');
  }
  for (let day = 1; day <= daysInMonth; day += 1) {
    const value = `${viewYear}-${pad(viewMonth + 1)}-${pad(day)}`;
    const selected = value === date;
    const isToday = value === today;
    cells.push(
      `<button class="datetime-day${selected ? " is-selected" : ""}${
        isToday ? " is-today" : ""
      }" type="button" role="gridcell" aria-selected="${selected}" data-date="${value}">${day}</button>`,
    );
  }
  ui.shotAtDays.innerHTML = cells.join("");
}

function openDatePicker() {
  if (datePickerState.open) return;
  hideAllCombos();
  const wall = readShotAtValue();
  const date = parseShotAt(wall) || new Date();
  datePickerState.open = true;
  datePickerState.viewYear = date.getFullYear();
  datePickerState.viewMonth = date.getMonth();
  datePickerState.date = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )}`;
  datePickerState.hour = date.getHours();
  datePickerState.minute = date.getMinutes();
  renderDatePicker();
  ui.shotAtPicker.hidden = false;
  ui.shotAt.setAttribute("aria-expanded", "true");
  ui.shotAtPickerBtn.setAttribute("aria-expanded", "true");
  requestAnimationFrame(() => ui.shotAtPicker.scrollIntoView({ block: "nearest" }));
}

function closeDatePicker() {
  datePickerState.open = false;
  ui.shotAtPicker.hidden = true;
  ui.shotAt.setAttribute("aria-expanded", "false");
  ui.shotAtPickerBtn.setAttribute("aria-expanded", "false");
}

function commitDatePicker() {
  const hour = Math.min(23, Math.max(0, Number(ui.shotAtHour.value) || 0));
  const minute = Math.min(59, Math.max(0, Number(ui.shotAtMinute.value) || 0));
  const wall = `${datePickerState.date}T${pad(hour)}:${pad(minute)}`;
  setShotAtValue(wall);
  closeDatePicker();
  ui.shotAt.dispatchEvent(new Event("input", { bubbles: true }));
  ui.shotAt.dispatchEvent(new Event("change", { bubbles: true }));
  markFormDirty();
}

function setupDatePicker() {
  ui.shotAt.addEventListener("click", () => openDatePicker());
  ui.shotAt.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
      event.preventDefault();
      openDatePicker();
    }
  });
  ui.shotAtPickerBtn.addEventListener("click", () => openDatePicker());
  ui.shotAtPrev.addEventListener("click", () => {
    datePickerState.viewMonth -= 1;
    if (datePickerState.viewMonth < 0) {
      datePickerState.viewMonth = 11;
      datePickerState.viewYear -= 1;
    }
    renderDatePicker();
  });
  ui.shotAtNext.addEventListener("click", () => {
    datePickerState.viewMonth += 1;
    if (datePickerState.viewMonth > 11) {
      datePickerState.viewMonth = 0;
      datePickerState.viewYear += 1;
    }
    renderDatePicker();
  });
  ui.shotAtDays.addEventListener("click", (event) => {
    const button = event.target.closest("[data-date]");
    if (!button) return;
    datePickerState.date = button.dataset.date;
    renderDatePicker();
  });
  ui.shotAtHour.addEventListener("input", () => {
    ui.shotAtHour.value = ui.shotAtHour.value.replace(/\D/g, "").slice(0, 2);
    datePickerState.hour = Math.min(23, Number(ui.shotAtHour.value) || 0);
  });
  ui.shotAtMinute.addEventListener("input", () => {
    ui.shotAtMinute.value = ui.shotAtMinute.value.replace(/\D/g, "").slice(0, 2);
    datePickerState.minute = Math.min(59, Number(ui.shotAtMinute.value) || 0);
  });
  ui.shotAtNow.addEventListener("click", () => {
    const now = new Date();
    datePickerState.viewYear = now.getFullYear();
    datePickerState.viewMonth = now.getMonth();
    datePickerState.date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(
      now.getDate(),
    )}`;
    datePickerState.hour = now.getHours();
    datePickerState.minute = now.getMinutes();
    renderDatePicker();
  });
  ui.shotAtApply.addEventListener("click", commitDatePicker);
  ui.shotAtCancel.addEventListener("click", () => {
    closeDatePicker();
    ui.shotAt.focus({ preventScroll: true });
  });
  document.addEventListener("pointerdown", (event) => {
    if (!datePickerState.open) return;
    if (event.target.closest(".datetime-field")) return;
    closeDatePicker();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && datePickerState.open) {
      closeDatePicker();
      ui.shotAt.focus({ preventScroll: true });
    }
  });
}

function setLiveryChoice(enabled, { focus = false } = {}) {
  state.formSpecialLivery = Boolean(enabled);
  for (const button of ui.liveryChoiceButtons) {
    const active = (button.dataset.liveryChoice === "yes") === state.formSpecialLivery;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  ui.liveryNameField.hidden = !state.formSpecialLivery;
  if (!state.formSpecialLivery) {
    const config = comboState.configs.find((item) => item.key === "liveryName");
    if (config) hideCombo(config);
  }
  if (state.formSpecialLivery && focus) {
    setTimeout(() => {
      if (!ui.liveryNameField.hidden) ui.liveryName.focus({ preventScroll: false });
    }, 60);
  }
}

/* ---------- Batch import and EXIF ---------- */

function blankBatchFields(exif, timeZone) {
  const now = localDatetimeValue();
  const selectedOffset = normalizeOffsetChoice(timeZone) || DEFAULT_TIMEZONE;
  return {
    registration: "",
    aircraftType: "",
    airlineCode: "",
    shotAt: exif?.date?.wall || now,
    shotOffset: exif?.offset || selectedOffset,
    shotTimezone: exif ? exif.timezone || "" : selectedOffset,
    offsetSource: exif?.offsetSource || "zone",
    airport: "",
    spot: "",
    device: exif?.device || "",
    lens: exif?.lens || "",
    notes: "",
    specialLivery: false,
    liveryName: "",
  };
}

function itemPhotoInfo(item) {
  if (!item.photo) return item.error ? "照片读取失败" : "未读取照片";
  return `已压缩 · ${formatBytes(item.bytes)} · ${item.width}×${item.height}`;
}

function resetBatchMode() {
  state.batch = {
    active: false,
    items: [],
    index: -1,
    processing: false,
    timezone: ui.exifTimezone?.value || readPref(PREFS.timezone) || DEFAULT_TIMEZONE,
    progress: 0,
    warnings: null,
  };
  state.lastExif = null;
  if (ui.batchPhotoInput) ui.batchPhotoInput.value = "";
  if (ui.batchBar) ui.batchBar.hidden = true;
  if (ui.batchGlobal) ui.batchGlobal.hidden = true;
  if (ui.batchGlobalPanel) ui.batchGlobalPanel.hidden = true;
  if (ui.entryFormGrid) ui.entryFormGrid.hidden = false;
  if (ui.photoDrop) ui.photoDrop.hidden = false;
  if (ui.batchLaunch) ui.batchLaunch.hidden = Boolean(state.editingId);
  if (ui.exifBanner) ui.exifBanner.hidden = true;
  if (ui.shotAtHint) ui.shotAtHint.hidden = true;
  syncTimezoneControl();
}

function batchPositionText() {
  const { items, index, processing, progress } = state.batch;
  if (processing) return `处理中 ${pad(progress)} / ${pad(items.length)}`;
  if (index < 0) return `全局 · ${pad(items.length)}`;
  return `${pad(index + 1)} / ${pad(items.length)}`;
}

function updateBatchChrome() {
  const batch = state.batch;
  const active = batch.active;
  const global = active && batch.index < 0;
  syncTimezoneControl();
  if (!active) {
    ui.batchLaunch.hidden = Boolean(state.editingId);
    ui.batchBar.hidden = true;
    ui.photoDrop.hidden = false;
    ui.batchGlobal.hidden = true;
    ui.batchGlobalPanel.hidden = true;
    ui.entryFormGrid.hidden = false;
    ui.exifBanner.hidden = !state.lastExif;
    ui.photoTools.hidden = false;
    ui.photoTip.hidden = false;
    ui.saveEntryText.textContent = state.editingId ? "保存修改" : "保存档案";
    ui.saveEntryBtn.disabled = false;
    return;
  }

  ui.batchLaunch.hidden = true;
  ui.batchBar.hidden = false;
  ui.photoDrop.hidden = global;
  ui.batchGlobal.hidden = !global;
  ui.batchGlobalPanel.hidden = !global;
  ui.entryFormGrid.hidden = global;
  ui.exifBanner.hidden = global || !batch.items[batch.index]?.exif;
  ui.photoTools.hidden = global;
  ui.photoTip.hidden = true;
  ui.batchPosition.textContent = batchPositionText();
  ui.batchBarHint.textContent = batch.processing
    ? "读取 EXIF · 压缩照片"
    : global
      ? "全部照片"
      : "编辑单张";
  ui.batchPrev.disabled = batch.processing || batch.index < 0 || !batch.items.length;
  ui.batchNext.disabled =
    batch.processing || !batch.items.length || batch.index >= batch.items.length - 1;
  ui.entryDialogTitle.textContent = "批量导入";
  ui.entryEyebrow.innerHTML = global
    ? '<span class="eyebrow-dot"></span> BATCH IMPORT'
    : `<span class="eyebrow-dot"></span> BATCH · ${pad(batch.index + 1)} / ${pad(
        batch.items.length,
      )}`;
  ui.saveEntryText.textContent = batch.processing
    ? "处理中…"
    : `保存全部 · ${pad(batch.items.length)}`;
  ui.saveEntryBtn.disabled = batch.processing || !batch.items.length || state.saving;
}

function renderBatchGlobalThumbs() {
  const items = state.batch.items;
  ui.batchGlobalCount.textContent = `${pad(items.length)} 张`;
  ui.batchThumbs.innerHTML = items
    .map((item, index) => {
      const photo = item.photo
        ? `<img src="${escapeAttr(item.photo)}" alt="" />`
        : `<span class="batch-thumb-empty"><svg class="icon"><use href="#i-${
            item.error ? "alert" : "image"
          }" /></svg></span>`;
      return `<div class="batch-thumb-wrap${state.batch.index === index ? " is-current" : ""}">
        <button class="batch-thumb" type="button" data-batch-open="${index}" aria-label="编辑第 ${index + 1} 张照片">
          ${photo}
          <span class="batch-thumb-no">${pad(index + 1)}</span>
          ${item.error ? '<span class="batch-thumb-error">读取失败</span>' : ""}
        </button>
        <button class="batch-thumb-delete" type="button" data-batch-remove="${index}" aria-label="移除第 ${index + 1} 张照片">
          <svg class="icon"><use href="#i-close" /></svg>
        </button>
      </div>`;
    })
    .join("");
}

function commonBatchValue(field) {
  const values = state.batch.items.map((item) => (item.fields[field] || "").trim());
  if (!values.length) return { value: "", consistent: true };
  const first = values[0];
  return { value: first, consistent: values.every((value) => value === first) };
}

function syncBatchFields() {
  const fields = [
    ["airport", ui.batchAirport, ui.batchAirportHint, "统一填写机场"],
    ["spot", ui.batchSpot, ui.batchSpotHint, "统一填写机位"],
    ["device", ui.batchDevice, ui.batchDeviceHint, "统一填写设备"],
  ];
  for (const [key, input, hint, placeholder] of fields) {
    const { value, consistent } = commonBatchValue(key);
    const locked = !consistent || state.batch.processing;
    input.disabled = locked;
    input.placeholder = consistent ? placeholder : "多张照片内容不同";
    if (document.activeElement !== input) input.value = consistent ? value : "";
    if (hint) {
      hint.textContent = !consistent
        ? "多张照片内容不同，需逐张修改"
        : state.batch.processing
          ? "照片读取中，请稍候"
          : value
            ? `已统一填写，将写入 ${state.batch.items.length} 张照片`
            : "所有照片均为空，可统一填写";
      hint.classList.toggle("is-locked", !consistent);
    }
  }
}

function renderBatchOverview() {
  const items = state.batch.items;
  const withoutTime = items.filter((item) => !item.exif?.date).length;
  const withoutDevice = items.filter((item) => !item.exif?.device).length;
  const bytes = items.reduce((sum, item) => sum + (item.bytes || 0), 0);
  const progress = state.batch.processing
    ? `<p class="batch-progress"><span class="spinner"></span> 正在读取第 ${Math.min(
        state.batch.progress + 1,
        items.length,
      )} / ${items.length} 张…</p>`
    : "";
  ui.batchOverview.innerHTML = `<div class="batch-overview-grid">
    <div><span>照片</span><strong>${pad(items.length)}</strong></div>
    <div><span>缺时间</span><strong${withoutTime ? ' class="is-warn"' : ""}>${pad(
      withoutTime,
    )}</strong></div>
    <div><span>缺设备</span><strong${withoutDevice ? ' class="is-warn"' : ""}>${pad(
      withoutDevice,
    )}</strong></div>
    <div><span>体积</span><strong>${formatBytes(bytes)}</strong></div>
  </div>${progress}<p class="batch-overview-note">拍摄时间未读取到的照片会先使用导入时间；逐张页面可继续补充注册号、机型等信息。</p>`;
}

function renderBatchGlobalView() {
  updateBatchChrome();
  renderBatchGlobalThumbs();
  syncBatchFields();
  renderBatchOverview();
  ui.formScroll.scrollTop = 0;
}

function renderExifBanner(exif) {
  if (!exif) {
    ui.exifBanner.hidden = true;
    ui.shotAtHint.hidden = true;
    return;
  }
  const missingCore = exif.missing.filter(
    (field) => field === "拍摄时间" || field === "拍摄设备",
  );
  ui.exifBanner.hidden = false;
  ui.exifBanner.classList.toggle("is-warning", missingCore.length > 0 || !exif.ok);
  const title = exif.ok
    ? missingCore.length
      ? "EXIF 信息不完整"
      : "EXIF 已读取"
    : "未读取到 EXIF";
  const detail = exif.ok
    ? [exif.summary, exif.zoneText].filter(Boolean).join(" · ")
    : "这张照片没有可读取的 EXIF，可能是截图或经过社交软件压缩。";
  const missing = exif.missing.length
    ? `<span class="exif-banner-missing">缺少：${escapeHtml(exif.missing.join("、"))}</span>`
    : "";
  ui.exifBanner.innerHTML = `<svg class="icon"><use href="#i-${
    missingCore.length || !exif.ok ? "alert" : "camera"
  }" /></svg><div><strong>${title}</strong><span>${escapeHtml(
    detail,
  )}</span>${missing}</div>`;
  if (exif.date) {
    ui.shotAtHint.hidden = false;
    ui.shotAtHint.textContent = `${exif.zoneText} · 已自动填入`;
  } else {
    ui.shotAtHint.hidden = true;
  }
}

function syncTimezoneControl() {
  if (!ui.exifTimezone) return;
  const locked =
    !state.batch.active &&
    state.formOffsetSource === "exif" &&
    Boolean(state.formShotOffset);
  ui.exifTimezone.disabled = locked;
  ui.exifTimezone.title = locked
    ? "照片 EXIF 已包含时区，时间以照片记录为准"
    : "没有 EXIF 时区时使用的时区";
}

function applyFieldsToForm(fields) {
  hideAllCombos();
  if (datePickerState.open) closeDatePicker();
  ui.registration.value = fields.registration || "";
  ui.aircraftType.value = fields.aircraftType || "";
  ui.airlineCode.value = (fields.airlineCode || "").toUpperCase();
  setShotAtValue(fields.shotAt || localDatetimeValue());
  ui.airport.value = fields.airport || "";
  ui.spotField.value = fields.spot || "";
  ui.device.value = fields.device || "";
  ui.lens.value = fields.lens || "";
  ui.notes.value = fields.notes || "";
  ui.liveryName.value = fields.liveryName || "";
  state.formShotOffset = fields.shotOffset || "";
  state.formShotTimezone = fields.shotTimezone || "";
  state.formOffsetSource = fields.offsetSource || "";
  setLiveryChoice(Boolean(fields.specialLivery));
  updateAirlineHint();
  syncTimezoneControl();
}

function readFormFields() {
  const shotAt = readShotAtValue();
  if (state.formOffsetSource === "zone" && state.formShotTimezone && shotAt) {
    state.formShotOffset =
      normalizeOffsetChoice(state.formShotTimezone) ||
      state.formShotOffset ||
      DEFAULT_TIMEZONE;
    state.formShotTimezone = state.formShotOffset;
  }
  return {
    registration: ui.registration.value.trim().toUpperCase(),
    aircraftType: ui.aircraftType.value.trim(),
    airlineCode: ui.airlineCode.value.trim().toUpperCase().replace(/\s+/g, ""),
    shotAt,
    shotOffset: state.formShotOffset,
    shotTimezone: state.formShotTimezone,
    offsetSource: state.formOffsetSource,
    airport: ui.airport.value.trim(),
    spot: ui.spotField.value.trim(),
    device: ui.device.value.trim(),
    lens: ui.lens.value.trim(),
    notes: ui.notes.value.trim(),
    specialLivery: Boolean(state.formSpecialLivery),
    liveryName: state.formSpecialLivery ? ui.liveryName.value.trim() : "",
  };
}

function captureCurrentBatchItem() {
  if (!state.batch.active || state.batch.index < 0) return;
  const item = state.batch.items[state.batch.index];
  if (!item) return;
  item.fields = readFormFields();
  item.photo = state.pendingPhoto;
  item.photoInfo = ui.photoFileInfo.textContent;
}

function renderBatchItemView() {
  const item = state.batch.items[state.batch.index];
  if (!item) {
    renderBatchGlobalView();
    return;
  }
  updateBatchChrome();
  ui.photoDrop.hidden = false;
  ui.batchGlobal.hidden = true;
  ui.batchGlobalPanel.hidden = true;
  ui.entryFormGrid.hidden = false;
  applyFieldsToForm(item.fields);
  state.pendingPhoto = item.photo;
  state.pendingPhotoBlob = null;
  state.pendingPhotoSize = 0;
  state.pendingPhotoMime = "";
  renderPhotoState(itemPhotoInfo(item));
  ui.removePhoto.hidden = true;
  ui.photoChange.hidden = true;
  ui.photoInput.setAttribute("aria-label", `第 ${state.batch.index + 1} 张照片，批量导入中不可替换`);
  renderExifBanner(item.exif);
  hideAirlineSuggestions();
  clearFormErrors();
  ui.formScroll.scrollTop = 0;
}

function goToBatchItem(index) {
  if (!state.batch.active || state.batch.processing) return;
  if (state.batch.index >= 0) captureCurrentBatchItem();
  if (index < 0) {
    state.batch.index = -1;
    renderBatchGlobalView();
    return;
  }
  state.batch.index = Math.max(0, Math.min(index, state.batch.items.length - 1));
  renderBatchItemView();
}

function navigateBatch(delta) {
  if (!state.batch.active || state.batch.processing) return;
  if (state.batch.index < 0 && delta > 0) {
    goToBatchItem(0);
    return;
  }
  goToBatchItem(state.batch.index + delta);
}

function removeBatchItem(index) {
  if (!state.batch.active || state.batch.processing) return;
  const removed = state.batch.items[index];
  if (removed?.photo) releaseRuntimePhotoUrl(removed.photo);
  state.batch.items.splice(index, 1);
  if (state.batch.index >= state.batch.items.length) {
    state.batch.index = Math.max(-1, state.batch.items.length - 1);
  }
  if (!state.batch.items.length) {
    resetBatchMode();
    ui.entryForm.reset();
    setShotAtValue(localDatetimeValue());
    state.pendingPhoto = "";
    state.pendingPhotoBlob = null;
    state.pendingPhotoSize = 0;
    state.pendingPhotoMime = "";
    renderPhotoState();
    showToast("批量队列已清空", "info");
    return;
  }
  markFormDirty();
  renderBatchGlobalView();
}

async function processBatchItems() {
  const timeZone = state.batch.timezone;
  state.batch.processing = true;
  state.batch.progress = 0;
  renderBatchGlobalView();
  for (let index = 0; index < state.batch.items.length; index += 1) {
    const item = state.batch.items[index];
    let exif = normalizeExif(null, timeZone);
    try {
      exif = await readPhotoExif(item.file, timeZone);
      item.exif = exif;
      item.fields = blankBatchFields(exif, timeZone);
      const result = await compressImage(item.file);
      item.photoBlob = result.blob;
      item.photo = makeRuntimePhotoUrl(result.blob);
      item.bytes = result.bytes;
      item.mime = result.mime;
      item.width = result.width;
      item.height = result.height;
    } catch (error) {
      item.error = error.message || "照片读取失败";
      item.exif = exif;
      item.fields = item.fields || blankBatchFields(exif, timeZone);
      showToast(`${item.fileName}：${item.error}`, "error");
    }
    state.batch.progress = index + 1;
    renderBatchGlobalView();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  state.batch.processing = false;
  renderBatchGlobalView();
  ui.saveEntryBtn.disabled = false;
  showBatchExifSummary();
}

function showBatchExifSummary() {
  const items = state.batch.items;
  const noExif = items.filter((item) => !item.exif?.ok).length;
  const noTime = items.filter((item) => !item.exif?.date).length;
  const noDevice = items.filter((item) => !item.exif?.device).length;
  if (!noExif && !noTime && !noDevice) return;
  const parts = [];
  if (noExif) parts.push(`${noExif} 张没有可读取的 EXIF 信息`);
  if (noTime) parts.push(`${noTime} 张缺少拍摄时间，已先使用导入时间`);
  if (noDevice) parts.push(`${noDevice} 张缺少拍摄设备`);
  showNotice(
    "批量照片的 EXIF 提示",
    `共 ${items.length} 张照片。${parts.join("；")}。缺失字段可以在逐张页面手动补充，或直接使用当前内容保存。`,
  );
}

function showSingleExifNotice(exif) {
  if (!exif || (exif.ok && !exif.missing.some((field) => field !== "镜头信息"))) return;
  if (!exif.ok) {
    showNotice(
      "这张照片没有 EXIF",
      "可能是截图，或经过微信等社交软件压缩。拍摄时间已保留为当前时间，设备和镜头可以手动填写。",
    );
    return;
  }
  showNotice(
    "照片的 EXIF 不完整",
    `未读取到：${exif.missing.join("、")}。已读取到的信息会自动填入，缺失项可以手动补充。`,
  );
}

function fieldsFromFormWithAirline() {
  const fields = readFormFields();
  const airlineCode = fields.airlineCode;
  fields.airline = airlineNameForCode(airlineCode) || "";
  return fields;
}

function buildBatchEntry(item) {
  const fields = { ...item.fields };
  const now = new Date().toISOString();
  const airline = airlineNameForCode(fields.airlineCode) || "";
  return sanitizeEntry({
    ...fields,
    airline,
    photo: "",
    id: uid(),
    demo: false,
    createdAt: now,
    updatedAt: now,
  });
}

function validateBatchItems() {
  captureCurrentBatchItem();
  for (let index = 0; index < state.batch.items.length; index += 1) {
    const item = state.batch.items[index];
    const fields = item.fields || {};
    if (!fields.registration?.trim()) {
      goToBatchItem(index);
      clearFormErrors();
      setFormError(ui.registration, ui.registrationError, "请填写飞机注册号");
      ui.registration.focus();
      showToast(`第 ${index + 1} 张还缺飞机注册号`, "error");
      return false;
    }
    if (!fields.shotAt || !parseShotAt(fields.shotAt)) {
      goToBatchItem(index);
      clearFormErrors();
      setFormError(ui.shotAt, ui.shotAtError, "请选择有效的拍摄时间");
      ui.shotAt.focus();
      showToast(`第 ${index + 1} 张的拍摄时间无效`, "error");
      return false;
    }
  }
  return true;
}

async function saveBatchEntries(event) {
  event.preventDefault();
  if (state.batch.processing || state.saving) return;
  if (!validateBatchItems()) return;
  const broken = state.batch.items.findIndex((item) => item.error || !item.photoBlob);
  if (broken >= 0) {
    goToBatchItem(broken);
    showToast(`第 ${broken + 1} 张照片处理失败，请移除后重试`, "error");
    return;
  }

  const total = state.batch.items.length;
  const saved = [];
  const savedKeys = new Set();
  state.saving = true;
  ui.saveEntryBtn.disabled = true;
  ui.saveEntryBtn.classList.add("is-saving");
  try {
    for (let index = 0; index < state.batch.items.length; index += 1) {
      const item = state.batch.items[index];
      ui.saveEntryText.textContent = `保存 ${index + 1} / ${total}`;
      const photoId = uid();
      const blob = item.photoBlob;
      await idbPhotoPut({
        id: photoId,
        blob,
        mime: blob.type || item.mime || "image/webp",
        size: blob.size,
      }).catch((error) => {
        throw friendlyStorageError(error);
      });
      const candidate = sanitizeEntry({
        ...buildBatchEntry(item),
        photo: `idb:${photoId}`,
        photoId,
        photoSize: blob.size,
        photoMime: blob.type || item.mime || "image/webp",
      });
      if (!candidate) throw new Error("档案信息不完整，请检查后重试。");
      const stored = await idbPut(candidate).catch((error) => {
        throw friendlyStorageError(error);
      });
      saved.push({ ...stored, photo: item.photo, photoBlob: undefined });
      savedKeys.add(item.key);
    }

    state.entries.unshift(...saved);
    addArchiveBytes(saved);
    state.formDirty = false;
    state.saving = false;
    closeDialog(ui.entryDialog);
    resetBatchMode();
    renderAll();
    showToast(`已保存 ${saved.length} 条档案`, "success");
  } catch (error) {
    if (saved.length) {
      state.entries.unshift(...saved);
      addArchiveBytes(saved);
      state.batch.items = state.batch.items.filter((item) => !savedKeys.has(item.key));
      state.batch.index = state.batch.items.length ? 0 : -1;
      renderAll();
      renderBatchGlobalView();
      showToast(
        `已保存 ${saved.length} 条，剩余 ${state.batch.items.length} 条失败：${
          error.message || "请重试"
        }`,
        "error",
      );
      if (!state.batch.items.length) {
        closeDialog(ui.entryDialog);
        resetBatchMode();
      }
    } else {
      showToast(error.message || "批量保存失败，请重试", "error");
    }
  } finally {
    state.saving = false;
    ui.saveEntryBtn.classList.remove("is-saving");
    if (!state.batch.active) {
      ui.saveEntryBtn.disabled = false;
      ui.saveEntryText.textContent = state.editingId ? "保存修改" : "保存档案";
    }
  }
}

async function handleBatchFiles(fileList) {
  const allFiles = [...(fileList || [])].filter((file) =>
    file.type?.startsWith("image/"),
  );
  diag("batch:handle-start", {
    received: (fileList?.length || 0),
    images: allFiles.length,
    entryOpen: ui.entryDialog.open,
  });
  if (!allFiles.length) return;
  const files = allFiles.slice(0, MAX_BATCH);
  if (allFiles.length > MAX_BATCH) {
    showToast(`单次最多导入 ${MAX_BATCH} 张，已取前 ${MAX_BATCH} 张。`, "error");
  }
  if (state.photoProcessing) {
    showToast("照片还在处理中，请稍后再试。", "error");
    return;
  }
  if (state.pendingPhoto) {
    const ok = await confirmAction({
      title: "开始批量导入？",
      message: "当前单张照片会被清空，批量队列里的照片需要重新填写档案信息。",
      confirmLabel: "开始导入",
      cancelLabel: "取消",
      danger: false,
    });
    if (!ok) return;
  }
  const timeZone = normalizeOffsetChoice(ui.exifTimezone.value) || DEFAULT_TIMEZONE;
  writePref(PREFS.timezone, timeZone);
  state.batch = {
    active: true,
    items: files.map((file) => ({
      key: uid(),
      file,
      fileName: file.name || "未命名照片",
      photo: "",
      bytes: 0,
      width: 0,
      height: 0,
      exif: null,
      fields: blankBatchFields(null, timeZone),
      error: "",
    })),
    index: -1,
    processing: false,
    timezone: timeZone,
    progress: 0,
    warnings: null,
  };
  state.editingId = null;
  state.pendingPhoto = "";
  state.formDirty = true;
  state.formShotOffset = timeZone;
  state.formShotTimezone = timeZone;
  state.formOffsetSource = "zone";
  ui.entryForm.reset();
  ui.exifTimezone.value = timeZone;
  state.batch.timezone = timeZone;
  setShotAtValue(localDatetimeValue());
  setLiveryChoice(false);
  clearFormErrors();
  ui.photoInput.value = "";
  ui.batchPhotoInput.value = "";
  renderBatchGlobalView();
  await processBatchItems();
}

async function openEntryDialog(entry = null) {
  if (detailDialogOpen()) {
    state.returnToDetailId = entry?.id || state.detailId || null;
    ui.detailDialog.close();
  } else {
    state.returnToDetailId = null;
  }

  if (entry?.photoId && !safePhoto(entry.photo)) {
    await hydratePhotoEntry(entry, photoHydrationGeneration);
  }
  state.editingId = entry?.id || null;
  state.pendingPhoto = entry?.photo ? safePhoto(entry.photo) : "";
  state.pendingPhotoBlob = null;
  state.pendingPhotoSize = entry?.photoSize || 0;
  state.pendingPhotoMime = entry?.photoMime || "";
  state.formDirty = false;
  state.photoProcessing = false;
  state.lastExif = null;
  state.shotAtTouched = Boolean(entry);
  const storedZone = readPref(PREFS.timezone);
  const preferredZone =
    normalizeOffsetChoice(storedZone) ||
    normalizeOffsetChoice(state.batch.timezone) ||
    DEFAULT_TIMEZONE;
  const activeZone =
    normalizeOffsetChoice(entry?.shotTimezone) ||
    normalizeOffset(entry?.shotOffset) ||
    preferredZone;
  ui.exifTimezone.value = activeZone;
  const entryOffsetSource = entry
    ? entry.shotTimezone
      ? "zone"
      : entry.shotOffset
        ? "exif"
        : "zone"
    : "zone";
  state.formShotTimezone =
    entryOffsetSource === "exif" ? "" : activeZone;
  state.formShotOffset =
    normalizeOffset(entry?.shotOffset) || activeZone;
  state.formOffsetSource = entryOffsetSource;
  resetBatchMode();
  clearFormErrors();
  hideAirlineSuggestions();
  hideAllCombos();
  if (datePickerState.open) closeDatePicker();
  ui.entryForm.reset();
  ui.exifTimezone.value = activeZone;
  state.batch.timezone = activeZone;
  ui.photoInput.value = "";
  ui.batchPhotoInput.value = "";
  ui.photoLoading.hidden = true;
  ui.photoChange.hidden = true;
  ui.photoInput.setAttribute("aria-label", "选择飞机照片");
  ui.entryForm.querySelector(".form-scroll").scrollTop = 0;

  if (entry) {
    ui.registration.value = entry.registration || "";
    ui.aircraftType.value = entry.aircraftType || "";
    ui.airlineCode.value = (
      entry.airlineCode ||
      airlineCodeForName(entry.airline) ||
      ""
    ).toUpperCase();
    setShotAtValue(dateParts(entry.shotAt).iso);
    ui.airport.value = entry.airport || "";
    ui.spotField.value = entry.spot || "";
    ui.device.value = entry.device || "";
    ui.lens.value = entry.lens || "";
    ui.notes.value = entry.notes || "";
    ui.liveryName.value = entry.liveryName || "";
    ui.entryEyebrow.innerHTML =
      '<span class="eyebrow-dot"></span> EDIT SIGHTING';
    ui.entryDialogTitle.textContent = "编辑档案";
    ui.saveEntryText.textContent = "保存修改";
  } else {
    setShotAtValue(localDatetimeValue());
    ui.entryEyebrow.innerHTML =
      '<span class="eyebrow-dot"></span> NEW SIGHTING';
    ui.entryDialogTitle.textContent = "记录新飞机";
    ui.saveEntryText.textContent = "保存档案";
  }

  updateAirlineHint();
  setLiveryChoice(Boolean(entry?.specialLivery || entry?.liveryName));
  renderPhotoState(entry?.photo ? "现有照片" : "");
  syncStorageUI();
  openDialog(ui.entryDialog);
  setTimeout(() => {
    if (!ui.registration.value) ui.registration.focus();
    else ui.entryDialog.querySelector(".close-btn")?.focus();
  }, 80);
}

function detailDialogOpen() {
  return Boolean(ui.detailDialog?.open);
}

async function requestCloseEntryDialog() {
  diag("entry:close-request", {
    saving: state.saving,
    photoProcessing: state.photoProcessing,
    batchProcessing: state.batch.processing,
    batchActive: state.batch.active,
    batchCount: state.batch.items.length,
    formDirty: state.formDirty,
    editingId: state.editingId || "",
    dialogOpen: ui.entryDialog.open,
    active: document.activeElement?.id || document.activeElement?.tagName || "",
  });
  if (state.saving) return;
  if (state.photoProcessing || state.batch.processing) {
    showToast(
      state.batch.processing ? "批量照片还在读取中，请稍候。" : "照片还在处理中，请稍等一秒。",
      "error",
    );
    return;
  }
  if (state.batch.active) {
    const ok = await confirmAction({
      title: `放弃这 ${state.batch.items.length} 张照片？`,
      message: "批量导入的内容还没有保存，关闭后需要重新选择照片。",
      confirmLabel: "放弃批量导入",
      cancelLabel: "继续编辑",
    });
    if (!ok) return;
  } else if (state.formDirty) {
    const ok = await confirmAction({
      title: "放弃这次修改？",
      message: "照片和填写的内容不会被保存。",
      confirmLabel: "放弃修改",
      cancelLabel: "继续编辑",
    });
    if (!ok) return;
  }
  state.formDirty = false;
  state.editingId = null;
  state.photoProcessing = false;
  state.pendingPhoto = "";
  state.pendingPhotoBlob = null;
  state.pendingPhotoSize = 0;
  state.pendingPhotoMime = "";
  state.lastExif = null;
  hideAirlineSuggestions();
  hideAllCombos();
  if (datePickerState.open) closeDatePicker();
  resetBatchMode();
  const returnId = state.returnToDetailId;
  state.returnToDetailId = null;
  closeDialog(ui.entryDialog, "entry-request");
  if (returnId) setTimeout(() => openDetail(returnId), 120);
}

function handleCloseButton(button) {
  const dialog = button.closest("dialog");
  if (!dialog) return;
  diag("dialog:close-button", { dialog: dialog.id || "(no id)" });
  if (dialog === ui.entryDialog) {
    requestCloseEntryDialog();
  } else {
    closeDialog(dialog);
  }
}

function markFormDirty() {
  state.formDirty = true;
}

async function compressImage(file) {
  if (!file?.type?.startsWith("image/")) {
    throw new Error("请选择 JPG、PNG、WebP 或 GIF 图片。");
  }
  if (file.size > 30 * 1024 * 1024) {
    throw new Error("图片不能超过 30MB，请先压缩后再上传。");
  }

  let source;
  try {
    source = await createImageBitmap(file);
  } catch {
    source = await loadImage(file);
  }
  const sourceWidth = source.width || source.naturalWidth;
  const sourceHeight = source.height || source.naturalHeight;
  if (!sourceWidth || !sourceHeight) {
    if (source.close) source.close();
    throw new Error("无法读取这张图片，请换一张 JPG / PNG / WebP 图片。");
  }
  const maxEdge = 1800;
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  context.fillStyle = "#090b09";
  context.fillRect(0, 0, width, height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, width, height);
  if (source.close) source.close();

  let quality = 0.84;
  const encode = (q) =>
    new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("照片压缩失败，请换一张图片重试。"));
      }, "image/webp", q);
    });
  let blob = await encode(quality);
  while (blob.size > 1.9 * 1024 * 1024 && quality > 0.5) {
    quality -= 0.08;
    blob = await encode(quality);
  }
  return { blob, bytes: blob.size, mime: blob.type, width, height };
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("无法读取这张图片，请换一张 JPG / PNG / WebP 图片。"));
    };
    image.src = url;
  });
}

function applyExifToSingleForm(exif) {
  if (!exif) return;
  if (exif.date && !state.shotAtTouched) {
    setShotAtValue(exif.date.wall);
  }
  if (exif.device && !ui.device.value.trim()) ui.device.value = exif.device;
  if (exif.lens && !ui.lens.value.trim()) ui.lens.value = exif.lens;
  if (exif.offset) {
    state.formShotOffset = exif.offset;
    state.formShotTimezone = exif.timezone || "";
    state.formOffsetSource = exif.offsetSource || "";
  }
  ui.shotAt.removeAttribute("aria-invalid");
  ui.shotAtError.textContent = "";
  syncTimezoneControl();
}

async function handlePhotoFile(file) {
  if (!file || state.photoProcessing) return;
  diag("photo:handle-start", {
    type: String(file.type || ""),
    size: file.size,
    entryOpen: ui.entryDialog.open,
  });
  state.photoProcessing = true;
  ui.photoInput.disabled = true;
  ui.photoLoading.hidden = false;
  ui.photoDrop.setAttribute("aria-busy", "true");
  try {
    const exif = await readPhotoExif(
      file,
      normalizeOffsetChoice(ui.exifTimezone.value) || DEFAULT_TIMEZONE,
    );
    state.lastExif = exif;
    diag("photo:exif-read", { hasDate: Boolean(exif.date), offset: exif.offset || "" });
    const result = await compressImage(file);
    diag("photo:compressed", {
      bytes: result.bytes,
      mime: result.mime,
      width: result.width,
      height: result.height,
    });
    state.pendingPhoto = makeRuntimePhotoUrl(result.blob);
    state.pendingPhotoBlob = result.blob;
    state.pendingPhotoSize = result.bytes;
    state.pendingPhotoMime = result.mime;
    applyExifToSingleForm(exif);
    markFormDirty();
    renderExifBanner(exif);
    renderPhotoState(
      `已压缩 · ${formatBytes(result.bytes)} · ${result.width}×${result.height}`,
    );
    setTimeout(() => showSingleExifNotice(exif), 160);
  } catch (error) {
    diag("photo:handle-error", {
      name: String(error?.name || ""),
      message: String(error?.message || error),
    });
    showToast(error.message || "照片处理失败", "error");
  } finally {
    diag("photo:handle-finally", { photoProcessing: false });
    state.photoProcessing = false;
    ui.photoInput.disabled = state.batch.active;
    ui.photoInput.classList.toggle("is-locked", state.batch.active);
    ui.photoDrop.classList.toggle("is-locked", state.batch.active);
    ui.photoLoading.hidden = true;
    ui.photoDrop.removeAttribute("aria-busy");
    ui.photoInput.value = "";
  }
}

async function saveEntry(event) {
  event.preventDefault();
  if (state.batch.active) {
    await saveBatchEntries(event);
    return;
  }
  if (state.saving) return;
  if (state.photoProcessing) {
    showToast("照片还在处理中，请稍等一秒。", "error");
    return;
  }
  clearFormErrors();
  const registration = ui.registration.value.trim().toUpperCase();
  const shotAt = readShotAtValue();
  let invalid = false;
  if (!registration) {
    setFormError(ui.registration, ui.registrationError, "请填写飞机注册号");
    invalid = true;
  }
  if (!shotAt || !parseShotAt(shotAt)) {
    setFormError(ui.shotAt, ui.shotAtError, "请选择有效的拍摄时间");
    invalid = true;
  }
  if (invalid) {
    (ui.registration.getAttribute("aria-invalid") === "true"
      ? ui.registration
      : ui.shotAt
    ).focus();
    return;
  }

  const existing = state.editingId
    ? state.entries.find((entry) => entry.id === state.editingId)
    : null;
  const now = new Date().toISOString();
  const airlineCode = ui.airlineCode.value.trim().toUpperCase().replace(/\s+/g, "");
  const airline =
    airlineNameForCode(airlineCode) ||
    (existing?.airlineCode === airlineCode ? existing.airline || "" : "");
  const specialLivery = Boolean(state.formSpecialLivery);
  const shotOffset =
    state.formOffsetSource === "zone" && state.formShotTimezone
      ? normalizeOffsetChoice(state.formShotTimezone) ||
        state.formShotOffset ||
        DEFAULT_TIMEZONE
      : state.formShotOffset || DEFAULT_TIMEZONE;
  const fields = {
    registration,
    aircraftType: ui.aircraftType.value.trim(),
    airline,
    airlineCode,
    shotAt,
    shotOffset,
    shotTimezone: state.formShotTimezone,
    airport: ui.airport.value.trim(),
    spot: ui.spotField.value.trim(),
    device: ui.device.value.trim(),
    lens: ui.lens.value.trim(),
    notes: ui.notes.value.trim(),
    specialLivery,
    liveryName: specialLivery ? ui.liveryName.value.trim() : "",
  };

  state.saving = true;
  ui.saveEntryBtn.classList.add("is-saving");
  ui.saveEntryBtn.disabled = true;
  ui.saveEntryText.textContent = "保存中…";
  let newPhoto = null;
  try {
    if (state.pendingPhotoBlob) {
      const photoId = uid();
      const blob = state.pendingPhotoBlob;
      await idbPhotoPut({
        id: photoId,
        blob,
        mime: blob.type || state.pendingPhotoMime || "image/webp",
        size: blob.size,
      }).catch((error) => {
        throw friendlyStorageError(error);
      });
      newPhoto = {
        photoId,
        photoSize: blob.size,
        photoMime: blob.type || state.pendingPhotoMime || "image/webp",
      };
    }
    const photo = state.pendingPhoto || "";
    const photoFields = newPhoto
      ? newPhoto
      : !photo
        ? { photoId: "", photoSize: 0, photoMime: "" }
        : existing
          ? {
              photoId: existing.photoId || "",
              photoSize: existing.photoSize || 0,
              photoMime: existing.photoMime || "",
            }
          : { photoId: "", photoSize: 0, photoMime: "" };
    let saved;
    if (existing) {
      const updated = {
        ...existing,
        ...fields,
        ...photoFields,
        photo,
        updatedAt: now,
      };
      saved = await idbPut(updated).catch((error) => {
        throw friendlyStorageError(error);
      });
      if (existing.photoId && existing.photoId !== saved.photoId) {
        await idbPhotoDelete(existing.photoId).catch(() => {});
      }
      state.entries = state.entries.map((entry) =>
        entry.id === saved.id ? saved : entry,
      );
      replaceArchiveBytes(existing, saved);
    } else {
      const candidate = sanitizeEntry({
        ...fields,
        ...photoFields,
        id: uid(),
        photo,
        demo: false,
        createdAt: now,
        updatedAt: now,
      });
      if (!candidate) throw new Error("档案信息不完整，请检查后重试。");
      saved = await idbPut(candidate).catch((error) => {
        throw friendlyStorageError(error);
      });
      state.entries.unshift(saved);
      addArchiveBytes(saved);
    }

    state.formDirty = false;
    state.pendingPhotoBlob = null;
    state.pendingPhotoSize = 0;
    state.pendingPhotoMime = "";
    const returnId = state.returnToDetailId;
    state.returnToDetailId = null;
    state.editingId = null;
    hideAirlineSuggestions();
    closeDialog(ui.entryDialog);
    renderAll();
    showToast(existing ? "档案已更新" : "已收进档案", "success");
    if (returnId) setTimeout(() => openDetail(returnId), 140);
  } catch (error) {
    if (newPhoto?.photoId) {
      await idbPhotoDelete(newPhoto.photoId).catch(() => {});
    }
    showToast(error.message || "保存失败，请稍后重试", "error");
  } finally {
    state.saving = false;
    ui.saveEntryBtn.classList.remove("is-saving");
    ui.saveEntryBtn.disabled = false;
    ui.saveEntryText.textContent = existing ? "保存修改" : "保存档案";
  }
}

/* ---------- Detail ---------- */

function openDetail(id) {
  if (!state.entries.length) return;
  const visible = computeVisible();
  let pool = visible.some((entry) => entry.id === id)
    ? visible
    : sortEntries(state.entries, "newest");
  let index = pool.findIndex((entry) => entry.id === id);
  if (index < 0) {
    pool = sortEntries(state.entries, "newest");
    index = 0;
  }
  state.detailList = pool;
  state.detailIndex = Math.max(0, index);
  state.detailId = pool[state.detailIndex]?.id || null;
  renderDetail();
  openDialog(ui.detailDialog);
  requestAnimationFrame(() => ui.detailDialog.focus({ preventScroll: true }));
}

function renderDetail() {
  const entry = state.detailList[state.detailIndex];
  if (!entry) return;
  state.detailId = entry.id;
  const photo = safePhoto(entry.photo);
  const date = dateParts(entry.shotAt);
  const location = [entry.airport, entry.spot].filter(Boolean).join(" · ");
  const airline = airlineLabel(entry, { full: true });
  const liveryName = (entry.liveryName || "").replace(/\s*彩绘\s*$/, "").trim();
  ui.detailReg.textContent = entry.registration;
  ui.detailType.textContent = entry.aircraftType || "未填写机型";
  ui.detailAirline.textContent = airline;
  ui.detailAirline.hidden = !airline;
  ui.detailLivery.hidden = !entry.specialLivery;
  ui.detailLiveryText.textContent = entry.specialLivery
    ? liveryName
      ? `彩绘涂装 · ${liveryName}`
      : "彩绘涂装"
    : "";
  ui.detailDate.textContent = date.full;
  ui.detailSpot.textContent = location || "未记录机位";
  ui.detailDevice.textContent = entry.device || "未记录设备";
  ui.detailLens.textContent = entry.lens || "—";
  ui.detailNotes.textContent = entry.notes || "";
  ui.detailDemo.hidden = !entry.demo;
  const serial = state.archiveSerials.get(entry.id) || 1;
  ui.detailPhotoNo.textContent = pad(serial);
  ui.detailPosition.textContent = `${pad(serial)} / ${pad(state.entries.length)}`;
  ui.prevEntryBtn.disabled = state.detailIndex <= 0;
  ui.nextEntryBtn.disabled = state.detailIndex >= state.detailList.length - 1;

  if (photo) {
    ui.detailImage.src = photo;
    ui.detailImage.alt = `${entry.registration} ${entry.aircraftType || ""}`.trim();
    ui.detailImage.hidden = false;
    ui.detailPhotoBg.src = photo;
    ui.detailPhotoBg.hidden = false;
    ui.detailPhotoEmpty.hidden = true;
  } else {
    ui.detailImage.removeAttribute("src");
    ui.detailImage.alt = "";
    ui.detailImage.hidden = true;
    ui.detailPhotoBg.removeAttribute("src");
    ui.detailPhotoBg.hidden = true;
    ui.detailPhotoEmpty.hidden = false;
    if (ui.detailPhotoEmptyText) {
      ui.detailPhotoEmptyText.textContent = entry.photoId ? "照片载入中…" : "NO PHOTOGRAPH";
    }
  }
  ui.detailScroll.scrollTop = 0;
}

function navigateDetail(delta) {
  const next = state.detailIndex + delta;
  if (next < 0 || next >= state.detailList.length) return;
  state.detailIndex = next;
  renderDetail();
}

function closeDetailDialog() {
  closeDialog(ui.detailDialog);
}

function editCurrentEntry() {
  const entry = state.detailList[state.detailIndex];
  if (!entry) return;
  openEntryDialog(entry);
}

async function deleteCurrentEntry() {
  const entry = state.detailList[state.detailIndex];
  if (!entry || state.busy) return;
  const ok = await confirmAction({
    title: `删除 ${entry.registration}？`,
    message: "这条档案会从当前存储位置永久删除，照片和备注都无法恢复。",
    confirmLabel: "删除档案",
  });
  if (!ok) return;
  state.busy = true;
  try {
    await idbDeleteEntry(entry);
    state.entries = state.entries.filter((item) => item.id !== entry.id);
    replaceArchiveBytes(entry, null);
    state.detailList = state.detailList.filter((item) => item.id !== entry.id);
    if (!state.detailList.length) {
      closeDetailDialog();
    } else {
      state.detailIndex = Math.min(state.detailIndex, state.detailList.length - 1);
      renderDetail();
    }
    renderAll();
    showToast("档案已删除", "success");
  } catch (error) {
    showToast(error.message || "删除失败", "error");
  } finally {
    state.busy = false;
  }
}

/* ---------- Data actions ---------- */

function setDataBusy(busy, message = "") {
  state.busy = busy;
  state.backupMessage = busy ? message : "";
  renderDataPanel();
}

function setBackupProgress(message) {
  state.backupMessage = message || "";
  if (ui.backupProgressText) ui.backupProgressText.textContent = state.backupMessage;
  if (ui.backupProgress) ui.backupProgress.hidden = !state.busy || !state.backupMessage;
}

function nextPaint() {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取照片失败"));
    reader.readAsDataURL(blob);
  });
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 90_000);
}

function backupStamp(date = new Date()) {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

function manifestMeta(entry) {
  const clean = sanitizeEntry({
    ...entry,
    photo: "",
    photoId: "",
    photoSize: 0,
    photoMime: "",
    demo: false,
  });
  if (!clean) return null;
  const { photo, photoId, photoSize, photoMime, demo, ...meta } = clean;
  return meta;
}

async function loadEntryPhoto(entry) {
  if (!entry) return null;
  if (entry.photoId) {
    const record = await idbPhotoGet(entry.photoId);
    if (record?.blob?.size) {
      return {
        blob: record.blob,
        mime: record.mime || record.blob.type || entry.photoMime || "image/jpeg",
      };
    }
    return null;
  }
  const photo = safePhoto(entry.photo);
  if (!photo) return null;
  if (photo.startsWith("idb:")) {
    const record = await idbPhotoGet(photo.slice(4));
    if (record?.blob?.size) {
      return {
        blob: record.blob,
        mime: record.mime || record.blob.type || entry.photoMime || "image/jpeg",
      };
    }
    return null;
  }
  if (photo.startsWith("data:image/")) {
    try {
      const blob = dataUrlToBlob(photo);
      return blob.size ? { blob, mime: blob.type || "image/jpeg" } : null;
    } catch {
      return null;
    }
  }
  try {
    const response = await fetch(photo, { cache: "no-store" });
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob.size ? { blob, mime: blob.type || entry.photoMime || "image/jpeg" } : null;
  } catch {
    return null;
  }
}

function packExportItems(items) {
  const parts = [];
  let current = [];
  let estimated = 192 * 1024;
  const encoder = new TextEncoder();
  for (const item of items) {
    const cost = (item.blob?.size || 0) + encoder.encode(JSON.stringify(item.meta)).length + 512;
    if (cost + 192 * 1024 > MAX_ZIP_BYTES) {
      throw new Error("单条档案的照片或信息超过 50MB，无法生成一个独立的备份包。");
    }
    if (current.length && estimated + cost > MAX_ZIP_BYTES) {
      parts.push(current);
      current = [];
      estimated = 192 * 1024;
    }
    current.push(item);
    estimated += cost;
  }
  if (current.length) parts.push(current);
  return parts;
}

async function exportBackupZip(entries, scope) {
  if (state.busy || !entries.length) return;
  setDataBusy(true, "正在整理照片…");
  try {
    const items = [];
    for (let index = 0; index < entries.length; index += 1) {
      setBackupProgress(`正在整理照片 ${index + 1} / ${entries.length}`);
      if (index % 3 === 0) await nextPaint();
      const meta = manifestMeta(entries[index]);
      if (!meta) continue;
      let photo = null;
      try {
        photo = await loadEntryPhoto(entries[index]);
      } catch {
        photo = null;
      }
      if (!photo?.blob) {
        items.push({ meta, blob: null, missing: true });
      } else {
        const mime = photo.mime || "image/jpeg";
        items.push({
          meta,
          blob: photo.blob,
          mime,
          ext: extensionForMime(mime),
          missing: false,
        });
      }
    }
    if (!items.length) throw new Error("当前没有可以导出的档案。");
    const parts = packExportItems(items);
    const exportedAt = new Date().toISOString();
    const backupId = uid();
    const stamp = backupStamp();
    const cleanScope =
      scope?.type === "range"
        ? { type: "range", from: scope.from, to: scope.to }
        : { type: "all" };
    const baseName =
      cleanScope.type === "range"
        ? `aerolog-${cleanScope.from}_${cleanScope.to}`
        : "aerolog-all";
    const downloads = [];
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      setBackupProgress(`正在生成备份包 ${partIndex + 1} / ${parts.length}`);
      await nextPaint();
      const partItems = parts[partIndex];
      const photos = [];
      const manifestEntries = [];
      let photoNumber = 0;
      for (const item of partItems) {
        if (item.blob) {
          photoNumber += 1;
          const name = `photos/${String(photoNumber).padStart(4, "0")}.${item.ext}`;
          const bytes = new Uint8Array(await item.blob.arrayBuffer());
          photos.push({ name, bytes });
          manifestEntries.push({
            ...item.meta,
            photoFile: name,
            photoMime: item.mime,
            photoSize: item.blob.size,
          });
        } else {
          manifestEntries.push({ ...item.meta, missingPhoto: true });
        }
      }
      const manifest = {
        app: "AEROLOG",
        format: "zip",
        version: 1,
        backupId,
        exportedAt,
        scope: cleanScope,
        part: { index: partIndex + 1, total: parts.length },
        entries: manifestEntries,
      };
      const zip = createBackupZip(manifest, photos);
      if (zip.size > MAX_ZIP_BYTES) {
        throw new Error("生成的备份包超过 50MB，请减少一次导出的档案数量后重试。");
      }
      const suffix = parts.length > 1 ? `-part${partIndex + 1}of${parts.length}` : "";
      downloads.push({ blob: zip, name: `${baseName}-${stamp}${suffix}.zip` });
    }
    for (let index = 0; index < downloads.length; index += 1) {
      downloadBlob(downloads[index].blob, downloads[index].name);
      if (index < downloads.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    const missing = items.filter((item) => item.missing).length;
    showToast(
      parts.length > 1
        ? `已生成 ${parts.length} 个备份包，每个不超过 50MB`
        : missing
          ? `备份已导出，有 ${missing} 条缺少照片`
          : `备份已导出 · ${items.length} 条档案`,
      "success",
    );
  } catch (error) {
    showToast(error.message || "导出失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function exportBackup() {
  return exportBackupZip([...state.entries], { type: "all" });
}

function openExportRangeDialog() {
  if (state.busy || !state.entries.length) return;
  const dates = state.entries
    .map((entry) => dateParts(entry.shotAt).iso)
    .filter(Boolean)
    .sort();
  if (!dates.length) {
    showToast("还没有可导出的拍摄日期。", "error");
    return;
  }
  ui.exportRangeFrom.value = dates[0];
  ui.exportRangeTo.value = dates[dates.length - 1];
  ui.exportRangeError.hidden = true;
  ui.exportRangeError.textContent = "";
  openDialog(ui.exportRangeDialog);
  requestAnimationFrame(() => ui.exportRangeDialog.focus({ preventScroll: true }));
}

function setRangeError(message) {
  ui.exportRangeError.textContent = message;
  ui.exportRangeError.hidden = false;
}

function confirmExportRange() {
  const from = ui.exportRangeFrom.value;
  const to = ui.exportRangeTo.value;
  if (!from || !to) {
    setRangeError("请选择开始日期和结束日期。");
    return;
  }
  if (from > to) {
    setRangeError("开始日期不能晚于结束日期。");
    return;
  }
  const selected = state.entries.filter((entry) => {
    const date = dateParts(entry.shotAt).iso;
    return date && date >= from && date <= to;
  });
  if (!selected.length) {
    setRangeError("这个日期段内没有拍到飞机，请换一个范围。");
    return;
  }
  closeDialog(ui.exportRangeDialog);
  exportBackupZip(selected, { type: "range", from, to });
}

async function exportJsonBackup() {
  if (state.busy || !state.entries.length) return;
  setDataBusy(true, "正在生成 JSON 兼容备份…");
  try {
    const entries = [];
    for (let index = 0; index < state.entries.length; index += 1) {
      setBackupProgress(`正在整理照片 ${index + 1} / ${state.entries.length}`);
      if (index % 3 === 0) await nextPaint();
      const meta = manifestMeta(state.entries[index]);
      if (!meta) continue;
      let photo = null;
      try {
        photo = await loadEntryPhoto(state.entries[index]);
      } catch {
        photo = null;
      }
      const dataUrl = photo?.blob ? await blobToDataUrl(photo.blob) : "";
      entries.push({ ...meta, photo: dataUrl });
    }
    const payload = {
      app: "AEROLOG",
      version: 1,
      exportedAt: new Date().toISOString(),
      entries,
    };
    const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
    downloadBlob(blob, `aerolog-backup-${backupStamp()}.json`);
    showToast(`JSON 兼容备份已导出 · ${entries.length} 条`, "success");
  } catch (error) {
    showToast(error.message || "导出失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function parseZipBackup(file) {
  if (file.size > MAX_ZIP_BYTES) {
    throw new Error("ZIP 文件超过 50MB，请导入拆分后的单个备份文件。");
  }
  const { manifest, files } = readBackupZip(await file.arrayBuffer());
  const items = [];
  for (const raw of manifest.entries) {
    const entry = sanitizeEntry({
      ...raw,
      photo: "",
      photoId: "",
      photoSize: 0,
      photoMime: "",
      demo: false,
    });
    if (!entry) continue;
    const name = typeof raw.photoFile === "string" ? raw.photoFile : "";
    const bytes = name ? files[name] : null;
    let blob = null;
    let mime = "";
    if (bytes?.byteLength) {
      mime = typeof raw.photoMime === "string" && raw.photoMime.startsWith("image/")
        ? raw.photoMime
        : mimeForName(name);
      blob = new Blob([bytes], { type: mime });
    }
    const missing = Boolean(raw.missingPhoto || (name && !blob));
    items.push({ entry, blob, mime, missing });
  }
  if (!items.length) throw new Error("备份里没有可导入的档案。");
  return { items, manifest };
}

async function parseLegacyJsonBackup(file) {
  if (file.size > 200 * 1024 * 1024) {
    throw new Error("JSON 备份文件不能超过 200MB，请使用 ZIP 备份。");
  }
  let payload;
  try {
    payload = JSON.parse(await file.text());
  } catch {
    throw new Error("这个文件不是有效的 AEROLOG 备份。");
  }
  const raw = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.entries)
      ? payload.entries
      : null;
  if (!raw) throw new Error("这个文件不是有效的 AEROLOG 备份。");
  if (raw.length > MAX_IMPORT_ENTRIES) throw new Error("备份中的档案数量过多。");
  const items = [];
  for (const source of raw) {
    const originalPhoto = typeof source?.photo === "string" ? source.photo.trim() : "";
    const entry = sanitizeEntry({
      ...source,
      photo: "",
      photoId: "",
      photoSize: 0,
      photoMime: "",
      demo: false,
    });
    if (!entry) continue;
    let blob = null;
    let keepPhoto = "";
    let missing = false;
    if (originalPhoto.startsWith("data:image/")) {
      try {
        blob = dataUrlToBlob(originalPhoto);
      } catch {
        missing = true;
      }
    } else if (originalPhoto) {
      const safe = safePhoto(originalPhoto);
      if (safe.startsWith("assets/")) keepPhoto = safe;
      else missing = true;
    }
    items.push({ entry, blob, mime: blob?.type || "", keepPhoto, missing });
  }
  if (!items.length) throw new Error("备份里没有可导入的档案。");
  return { items, manifest: null };
}

async function importBackupFile(file) {
  if (!file || state.busy) return;
  const lower = String(file.name || "").toLowerCase();
  const isJson = lower.endsWith(".json") || file.type.includes("json");
  let parsed;
  setDataBusy(true, isJson ? "正在读取旧版 JSON 备份…" : "正在读取 ZIP 备份…");
  try {
    await nextPaint();
    parsed = isJson ? await parseLegacyJsonBackup(file) : await parseZipBackup(file);
  } catch (error) {
    setDataBusy(false);
    showToast(error.message || "读取备份失败", "error");
    return;
  }
  setDataBusy(false);
  const items = parsed.items;
  const missingItems = items.filter((item) => item.missing);
  const partLabel =
    parsed.manifest?.part?.total > 1
      ? `（第 ${parsed.manifest.part.index} / ${parsed.manifest.part.total} 部分）`
      : "";
  const ok = await confirmAction({
    title: `导入 ${items.length} 条档案${partLabel}？`,
    message:
      `将合并到当前浏览器；如果 ID 相同，会覆盖已有的那一条。${
        missingItems.length ? `其中 ${missingItems.length} 条缺少照片，会保留档案信息。` : ""
      }导入前可以先导出一份备份。`,
    confirmLabel: "导入",
    cancelLabel: "取消",
    danger: false,
  });
  if (!ok) return;

  setDataBusy(true, `正在导入 0 / ${items.length}`);
  let done = 0;
  try {
    await localList();
    const existingRaw = await localRaw();
    const merged = new Map(existingRaw.map((entry) => [entry.id, entry]));
    for (const item of items) {
      setBackupProgress(`正在导入 ${done + 1} / ${items.length}`);
      if (done % 3 === 0) await nextPaint();
      const current = merged.get(item.entry.id);
      const entry = { ...item.entry };
      if (item.blob) {
        const photoId = uid();
        const mime = item.blob.type || item.mime || "image/jpeg";
        await idbPhotoPut({
          id: photoId,
          blob: item.blob,
          mime,
          size: item.blob.size,
        }).catch((error) => {
          throw friendlyStorageError(error);
        });
        entry.photoId = photoId;
        entry.photo = `idb:${photoId}`;
        entry.photoSize = item.blob.size;
        entry.photoMime = mime;
      } else if (item.keepPhoto) {
        entry.photo = item.keepPhoto;
        entry.photoId = "";
        entry.photoSize = 0;
        entry.photoMime = "";
      } else if (item.missing && current?.photoId) {
        entry.photo = current.photo || "";
        entry.photoId = current.photoId;
        entry.photoSize = current.photoSize || 0;
        entry.photoMime = current.photoMime || "";
      } else {
        entry.photo = "";
        entry.photoId = "";
        entry.photoSize = 0;
        entry.photoMime = "";
      }
      merged.set(entry.id, entry);
      done += 1;
    }
    await idbReplaceAll([...merged.values()]).catch((error) => {
      throw friendlyStorageError(error);
    });
    await idbSetMeta("seeded", true);
    stopPhotoHydration();
    releaseRuntimePhotoUrls();
    state.entries = await localList();
    refreshArchiveMetrics();
    renderAll();
    startPhotoHydration();
    showToast(`已导入 ${items.length} 条档案`, "success");
    if (missingItems.length) {
      const names = missingItems
        .slice(0, 6)
        .map((item) => item.entry.registration)
        .join("、");
      const more = missingItems.length > 6 ? ` 等` : "";
      showNotice(
        "备份中有缺少照片的档案",
        `有 ${missingItems.length} 条档案缺少照片：${names}${more}。已保留它们的档案信息，你可以稍后在编辑页补充照片。`,
      );
    }
  } catch (error) {
    showToast(error.message || "导入失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function refreshData({ silent = false } = {}) {
  if (state.busy) return;
  setDataBusy(true, "正在重新载入…");
  try {
    stopPhotoHydration();
    releaseRuntimePhotoUrls();
    state.entries = await localList();
    refreshArchiveMetrics();
    renderAll();
    startPhotoHydration();
    if (!silent) showToast("已重新载入当前档案", "success");
  } catch (error) {
    showToast(error.message || "重新载入失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function removeDemos() {
  if (state.busy) return;
  const demos = state.entries.filter((entry) => entry.demo);
  if (!demos.length) return;
  const ok = await confirmAction({
    title: `移除 ${demos.length} 条示例档案？`,
    message: "只会删除标记为示例的记录，你自己添加的档案不会受影响。",
    confirmLabel: "移除示例",
    danger: true,
  });
  if (!ok) return;
  setDataBusy(true, "正在移除示例…");
  try {
    const next = state.entries.filter((entry) => !entry.demo);
    await idbReplaceAll(next).catch((error) => {
      throw friendlyStorageError(error);
    });
    stopPhotoHydration();
    releaseRuntimePhotoUrls();
    state.entries = await localList();
    refreshArchiveMetrics();
    renderAll();
    startPhotoHydration();
    showToast(`已移除 ${demos.length} 条示例档案`, "success");
  } catch (error) {
    showToast(error.message || "移除示例失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function clearAllData() {
  if (state.busy) return;
  const ok = await confirmAction({
    title: "清空本地档案？",
    message: `当前 ${state.entries.length} 条档案及其照片会从当前浏览器永久删除。建议先导出备份。`,
    confirmLabel: "全部清空",
  });
  if (!ok) return;
  setDataBusy(true, "正在清空本地档案…");
  try {
    await idbClear();
    await idbSetMeta("seeded", true);
    stopPhotoHydration();
    releaseRuntimePhotoUrls();
    state.entries = [];
    refreshArchiveMetrics();
    state.query = "";
    state.spot = "";
    state.onlyLivery = false;
    ui.searchInput.value = "";
    renderAll();
    showToast("本地档案已清空", "success");
  } catch (error) {
    showToast(error.message || "清空失败", "error");
  } finally {
    setDataBusy(false);
  }
}

function openDataDialog() {
  syncInstallUI();
  syncPersistUI();
  renderDataPanel();
  openDialog(ui.dataDialog);
  requestAnimationFrame(() => ui.dataDialog.focus({ preventScroll: true }));
}

function resetFilters() {
  state.query = "";
  state.spot = "";
  state.onlyLivery = false;
  ui.searchInput.value = "";
  ui.spotFilter.value = "";
  renderCollection();
  ui.searchInput.focus();
}

/* ---------- Event wiring ---------- */

function bindEvents() {
  document.addEventListener("click", (event) => {
    const install = event.target.closest("[data-install-app]");
    if (install) {
      event.preventDefault();
      handleInstallApp();
      return;
    }
    const add = event.target.closest("[data-add]");
    if (add) {
      event.preventDefault();
      openEntryDialog();
      return;
    }
    const openData = event.target.closest("[data-open-data]");
    if (openData) {
      event.preventDefault();
      openDataDialog();
      return;
    }
    const close = event.target.closest("[data-close-dialog]");
    if (close) {
      event.preventDefault();
      handleCloseButton(close);
      return;
    }
    const emptyReset = event.target.closest("#emptyResetFilters");
    if (emptyReset) {
      resetFilters();
      return;
    }
  });

  document.addEventListener("change", (event) => {
    const input = event.target.closest?.("input.import-file-input");
    if (!input) return;
    const file = input.files?.[0];
    input.value = "";
    if (file && !state.busy) void importBackupFile(file);
  });

  for (const element of document.querySelectorAll("[data-view]")) {
    element.addEventListener("click", () => switchView(element.dataset.view));
  }
  document.querySelector(".skip-link")?.addEventListener("click", () => {
    switchView("archive", { scroll: false });
  });

  ui.featureCard.addEventListener("click", () => {
    if (state.featureEntry) openDetail(state.featureEntry.id);
    else openEntryDialog();
  });

  ui.archiveGrid.addEventListener("click", (event) => {
    const card = event.target.closest(".aircraft-card");
    if (!card) return;
    openDetail(card.dataset.id);
  });

  ui.searchInput.addEventListener("input", () => {
    state.query = ui.searchInput.value.trim();
    renderCollection();
  });
  ui.searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && ui.searchInput.value) {
      ui.searchInput.value = "";
      state.query = "";
      renderCollection();
    }
  });
  ui.spotFilter.addEventListener("change", () => {
    state.spot = ui.spotFilter.value;
    renderCollection();
  });
  ui.liveryFilterBtn.addEventListener("click", () => {
    state.onlyLivery = !state.onlyLivery;
    renderCollection();
  });
  ui.sortSelect.addEventListener("change", () => {
    state.sort = ui.sortSelect.value;
    writePref(PREFS.sort, state.sort);
    renderCollection();
  });
  ui.resetFilters.addEventListener("click", resetFilters);

  ui.gridViewBtn.addEventListener("click", () => setView("grid"));
  ui.listViewBtn.addEventListener("click", () => setView("list"));

  ui.entryForm.addEventListener("submit", saveEntry);
  ui.entryForm.addEventListener("input", (event) => {
    if (event.target === ui.registration) {
      const start = ui.registration.selectionStart;
      const end = ui.registration.selectionEnd;
      ui.registration.value = ui.registration.value.toUpperCase();
      if (start !== null) ui.registration.setSelectionRange(start, end);
      ui.registration.removeAttribute("aria-invalid");
      ui.registrationError.textContent = "";
    }
    if (event.target === ui.airlineCode) {
      const caret = ui.airlineCode.selectionStart ?? ui.airlineCode.value.length;
      ui.airlineCode.value = ui.airlineCode.value.toUpperCase().replace(/\s+/g, "");
      const next = Math.min(caret, ui.airlineCode.value.length);
      ui.airlineCode.setSelectionRange(next, next);
      renderAirlineSuggestions();
    }
    if (event.target === ui.shotAt) {
      state.shotAtTouched = true;
      ui.shotAt.removeAttribute("aria-invalid");
      ui.shotAtError.textContent = "";
      if (state.formOffsetSource === "zone" && state.formShotTimezone) {
        state.formShotOffset =
          normalizeOffsetChoice(state.formShotTimezone) ||
          state.formShotOffset;
      }
    }
    markFormDirty();
  });

  for (const button of ui.liveryChoiceButtons) {
    button.addEventListener("click", () => {
      setLiveryChoice(button.dataset.liveryChoice === "yes");
      markFormDirty();
    });
  }

  ui.airlineCode.addEventListener("focus", () => {
    if (ui.airlineCode.value.trim()) renderAirlineSuggestions();
  });
  ui.airlineCode.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown") {
      if (ui.airlineSuggest.hidden) renderAirlineSuggestions();
      if (state.airlineSuggestions.length) {
        event.preventDefault();
        setAirlineActiveIndex(
          state.airlineActiveIndex < 0 ? 0 : state.airlineActiveIndex + 1,
        );
      }
    } else if (event.key === "ArrowUp") {
      if (!ui.airlineSuggest.hidden && state.airlineSuggestions.length) {
        event.preventDefault();
        setAirlineActiveIndex(
          state.airlineActiveIndex < 0
            ? state.airlineSuggestions.length - 1
            : state.airlineActiveIndex - 1,
        );
      }
    } else if (event.key === "Enter" && !ui.airlineSuggest.hidden) {
      if (state.airlineSuggestions.length) {
        event.preventDefault();
        const index = state.airlineActiveIndex < 0 ? 0 : state.airlineActiveIndex;
        selectAirlineSuggestion(state.airlineSuggestions[index].code);
      }
    } else if (event.key === "Escape" && !ui.airlineSuggest.hidden) {
      event.preventDefault();
      hideAirlineSuggestions();
    }
  });
  ui.airlineCode.addEventListener("blur", (event) => {
    if (event.relatedTarget && !ui.airlineField.contains(event.relatedTarget)) {
      hideAirlineSuggestions();
    }
  });
  ui.airlineSuggestList.addEventListener("click", (event) => {
    const option = event.target.closest("[data-airline-code]");
    if (!option) return;
    selectAirlineSuggestion(option.dataset.airlineCode);
  });
  document.addEventListener("pointerdown", (event) => {
    if (!ui.airlineField.contains(event.target)) hideAirlineSuggestions();
  });

  ui.photoInput.addEventListener("change", () =>
    handlePhotoFile(ui.photoInput.files?.[0]),
  );
  trackFileInput("photo", ui.photoInput);
  trackFileInput("batch", ui.batchPhotoInput);
  document
    .querySelectorAll("input.import-file-input")
    .forEach((input) => trackFileInput("backup", input));
  ui.removePhoto.addEventListener("click", () => {
    if (state.batch.active) return;
    state.pendingPhoto = "";
    state.pendingPhotoBlob = null;
    state.pendingPhotoSize = 0;
    state.pendingPhotoMime = "";
    state.lastExif = null;
    state.formOffsetSource = "zone";
    state.formShotTimezone =
      normalizeOffsetChoice(ui.exifTimezone.value) || DEFAULT_TIMEZONE;
    state.formShotOffset = state.formShotTimezone;
    ui.exifBanner.hidden = true;
    ui.shotAtHint.hidden = true;
    markFormDirty();
    renderPhotoState();
    syncTimezoneControl();
  });
  for (const eventName of ["dragenter", "dragover"]) {
    ui.photoDrop.addEventListener(eventName, (event) => {
      event.preventDefault();
      if (!state.batch.active) ui.photoDrop.classList.add("is-dragging");
    });
  }
  for (const eventName of ["dragleave", "drop"]) {
    ui.photoDrop.addEventListener(eventName, (event) => {
      event.preventDefault();
      if (eventName === "dragleave" && ui.photoDrop.contains(event.relatedTarget)) return;
      ui.photoDrop.classList.remove("is-dragging");
    });
  }
  ui.photoDrop.addEventListener("drop", (event) => {
    if (state.batch.active) return;
    const files = [...(event.dataTransfer?.files || [])];
    if (files.length > 1) handleBatchFiles(files);
    else if (files[0]) handlePhotoFile(files[0]);
  });

  ui.batchPhotoInput.addEventListener("change", () => {
    const files = [...(ui.batchPhotoInput.files || [])];
    ui.batchPhotoInput.value = "";
    handleBatchFiles(files);
  });
  ui.exifTimezone.addEventListener("change", () => {
    const value = normalizeOffsetChoice(ui.exifTimezone.value) || DEFAULT_TIMEZONE;
    writePref(PREFS.timezone, value);
    state.batch.timezone = value;
    if (!state.batch.active && state.formOffsetSource !== "exif") {
      state.formShotTimezone = value;
      state.formOffsetSource = "zone";
      state.formShotOffset = value;
      if (state.lastExif && state.lastExif.offsetSource === "zone") {
        state.lastExif.offset = value;
        state.lastExif.timezone = value;
        state.lastExif.zoneText = `按 UTC${value} 解读`;
        state.formShotOffset = state.lastExif.offset;
        renderExifBanner(state.lastExif);
      }
    }
    syncTimezoneControl();
  });
  ui.batchPrev.addEventListener("click", () => navigateBatch(-1));
  ui.batchNext.addEventListener("click", () => navigateBatch(1));
  ui.batchThumbs.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-batch-remove]");
    if (remove) {
      event.preventDefault();
      removeBatchItem(Number(remove.dataset.batchRemove));
      return;
    }
    const open = event.target.closest("[data-batch-open]");
    if (open) goToBatchItem(Number(open.dataset.batchOpen));
  });
  const batchFieldMap = [
    [ui.batchAirport, "airport"],
    [ui.batchSpot, "spot"],
    [ui.batchDevice, "device"],
  ];
  for (const [input, field] of batchFieldMap) {
    input.addEventListener("input", () => {
      if (input.disabled) return;
      for (const item of state.batch.items) item.fields[field] = input.value;
      syncBatchFields();
      markFormDirty();
    });
  }

  ui.prevEntryBtn.addEventListener("click", () => navigateDetail(-1));
  ui.nextEntryBtn.addEventListener("click", () => navigateDetail(1));
  ui.editEntryBtn.addEventListener("click", editCurrentEntry);
  ui.deleteEntryBtn.addEventListener("click", deleteCurrentEntry);
  ui.detailDialog.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") navigateDetail(-1);
    if (event.key === "ArrowRight") navigateDetail(1);
  });

  ui.exportBtn.addEventListener("click", () => exportBackup());
  ui.exportRangeBtn.addEventListener("click", openExportRangeDialog);
  ui.exportJsonBtn.addEventListener("click", exportJsonBackup);
  ui.exportRangeCancel.addEventListener("click", () => closeDialog(ui.exportRangeDialog));
  ui.exportRangeConfirm.addEventListener("click", confirmExportRange);
  ui.refreshDataBtn.addEventListener("click", () => refreshData());
  ui.removeDemoBtn.addEventListener("click", removeDemos);
  ui.clearAllBtn.addEventListener("click", clearAllData);
  ui.clearDemoBtn.addEventListener("click", removeDemos);
  ui.persistBtn.addEventListener("click", () => {
    void requestPersistentStorage({ announce: true });
  });
  ui.typeLibraryBtn.addEventListener("click", openTypeLibrary);
  ui.typeLibraryForm.addEventListener("submit", addTypeLibraryEntry);
  ui.typeLibraryList.addEventListener("click", (event) => {
    const remove = event.target.closest("[data-type-delete]");
    if (remove) requestDeleteTypeLibraryEntry(remove.dataset.typeDelete);
  });
  ui.typeLibraryInput.addEventListener("input", () => {
    ui.typeLibraryError.textContent = "";
  });

  ui.confirmCancel.addEventListener("click", () => resolveConfirm(false));
  ui.confirmOk.addEventListener("click", () => resolveConfirm(true));
  ui.confirmDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveConfirm(false);
  });
  ui.confirmDialog.addEventListener("click", (event) => {
    if (event.target === ui.confirmDialog) resolveConfirm(false);
  });

  ui.noticeOk.addEventListener("click", closeNotice);
  ui.noticeDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeNotice();
  });
  ui.noticeDialog.addEventListener("click", (event) => {
    if (event.target === ui.noticeDialog) closeNotice();
  });

  ui.entryDialog.addEventListener("cancel", (event) => {
    if (event.target !== ui.entryDialog) return;
    if (ui.noticeDialog?.open) return;
    diag("entry:cancel-handler", {
      noticeOpen: Boolean(ui.noticeDialog?.open),
      formDirty: state.formDirty,
      batchActive: state.batch.active,
      active: document.activeElement?.id || document.activeElement?.tagName || "",
    });
    event.preventDefault();
    requestCloseEntryDialog();
  });
  for (const dialog of [
    ui.entryDialog,
    ui.detailDialog,
    ui.dataDialog,
    ui.typeLibraryDialog,
    ui.exportRangeDialog,
    ui.noticeDialog,
  ]) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      diag("dialog:backdrop-click", {
        dialog: dialog.id || "(no id)",
        isTrusted: event.isTrusted,
      });
      if (dialog === ui.entryDialog) requestCloseEntryDialog();
      else closeDialog(dialog);
    });
    dialog.addEventListener("close", syncBodyLock);
  }
  for (const dialog of document.querySelectorAll("dialog")) trackDialog(dialog);
  ui.detailDialog.addEventListener("close", syncBodyLock);

  document.addEventListener("keydown", (event) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "");
    const anyDialog = document.querySelector("dialog[open]");
    if (
      event.key === "/" &&
      !typing &&
      !anyDialog &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      event.preventDefault();
      if (state.pageView !== "archive") {
        switchView("archive", { scroll: false });
      }
      ui.searchInput.focus();
    }
    if (event.key === "Escape" && document.activeElement === ui.searchInput) {
      if (ui.searchInput.value) {
        ui.searchInput.value = "";
        state.query = "";
        renderCollection();
      }
    }
  });

  document.addEventListener(
    "error",
    (event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement)) return;
      if (image === ui.featureImage) {
        image.hidden = true;
        ui.featurePlaceholder.hidden = false;
      } else if (image === ui.detailImage) {
        image.hidden = true;
        ui.detailPhotoBg.hidden = true;
        ui.detailPhotoEmpty.hidden = false;
      } else if (image.closest(".card-media")) {
        image.hidden = true;
      }
    },
    true,
  );

  window.addEventListener("beforeunload", (event) => {
    if (state.formDirty || state.saving || state.batch.active) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

/* Start */
init().catch((error) => {
  diag("app:init-error", {
    name: String(error?.name || ""),
    message: String(error?.message || error),
  });
  console.error(error);
  showToast(error.message || "应用启动失败", "error");
});
