import { freshDemoEntries } from "./samples.js";
import {
  AIRLINES,
  airlineCodeForName,
  airlineNameForCode,
} from "./airlines.js";

/* =========================================================
   AEROLOG · client
   Local vault: IndexedDB (photos included).
   Cloud vault: self-hosted JSON API + uploaded image files.
   ========================================================= */

const PREFS = {
  mode: "aerolog.mode.v1",
  view: "aerolog.view.v1",
  sort: "aerolog.sort.v1",
};

const DB_NAME = "aerolog-vault";
const DB_VERSION = 1;
const ENTRY_STORE = "entries";
const META_STORE = "meta";
const SAMPLE_VERSION = 2;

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
  mode: "local",
  entries: [],
  visible: [],
  cloudAvailable: false,
  cloudCount: 0,
  query: "",
  spot: "",
  onlyLivery: false,
  sort: "newest",
  view: "grid",
  pageView: "archive",
  airlineSuggestions: [],
  airlineActiveIndex: -1,
  editingId: null,
  pendingPhoto: "",
  formSpecialLivery: false,
  formDirty: false,
  photoProcessing: false,
  saving: false,
  busy: false,
  detailId: null,
  detailList: [],
  detailIndex: 0,
  featureEntry: null,
  returnToDetailId: null,
  confirmResolver: null,
};

const ui = {};
let dbPromise = null;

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

function safePhoto(value) {
  if (typeof value !== "string") return "";
  const photo = value.trim();
  if (photo.startsWith("data:image/") || photo.startsWith("blob:")) return photo;
  if (photo.startsWith("./assets/")) return photo.slice(2);
  if (photo.startsWith("assets/")) return photo;
  // Older backups may still contain root-absolute demo asset URLs.
  if (photo.startsWith("/assets/")) return photo.slice(1);
  if (photo.startsWith("./uploads/")) return photo.slice(1);
  if (photo.startsWith("uploads/")) return photo;
  if (photo.startsWith("/uploads/")) return photo;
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
    airport: cleanText(input.airport, 120),
    spot: cleanText(input.spot, 160),
    device: cleanText(input.device, 120),
    lens: cleanText(input.lens, 120),
    notes: cleanText(input.notes, 2000),
    specialLivery,
    liveryName: specialLivery ? liveryName : "",
    photo: typeof input.photo === "string" ? input.photo : "",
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
    return new Blob([JSON.stringify(entries)]).size;
  } catch {
    return 0;
  }
}



/* ---------- IndexedDB local vault ---------- */

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("当前浏览器不支持本地数据库，请改用云端模式。"));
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
    tx.objectStore(ENTRY_STORE).put(entry);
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

async function idbClear() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readwrite");
    tx.objectStore(ENTRY_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("清空本地档案失败"));
  });
}

async function idbReplaceAll(entries) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readwrite");
    const store = tx.objectStore(ENTRY_STORE);
    store.clear();
    for (const entry of entries) store.put(entry);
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
  return entries.map(sanitizeEntry).filter(Boolean);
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

/* ---------- Cloud API ---------- */

async function apiRequest(path, options = {}) {
  const response = await fetch(path, {
    cache: "no-store",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const raw = await response.text();
  let payload = null;
  if (raw) {
    try {
      payload = JSON.parse(raw);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    throw new Error(payload?.error || `请求失败（${response.status}）`);
  }
  return payload;
}

async function cloudList() {
  const payload = await apiRequest("/api/entries");
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  state.cloudCount = entries.length;
  return entries.map(sanitizeEntry).filter(Boolean);
}

async function cloudCreate(entry) {
  const payload = await apiRequest("/api/entries", {
    method: "POST",
    body: JSON.stringify(entry),
  });
  if (!payload?.entry) throw new Error("云端没有返回档案数据");
  return sanitizeEntry(payload.entry) || entry;
}

async function cloudUpdate(entry) {
  const payload = await apiRequest(`/api/entries/${encodeURIComponent(entry.id)}`, {
    method: "PUT",
    body: JSON.stringify(entry),
  });
  if (!payload?.entry) throw new Error("云端没有返回档案数据");
  return sanitizeEntry(payload.entry) || entry;
}

async function cloudDelete(id) {
  await apiRequest(`/api/entries/${encodeURIComponent(id)}`, { method: "DELETE" });
}

async function cloudClear() {
  await apiRequest("/api/entries?confirm=all", { method: "DELETE" });
}

async function cloudUploadPhoto(dataUrl) {
  const payload = await apiRequest("/api/uploads", {
    method: "POST",
    body: JSON.stringify({ dataUrl }),
  });
  if (!payload?.url) throw new Error("照片上传失败");
  return payload.url;
}

async function checkCloudHealth({ announce = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4200);
  if (ui.cloudStatusText) {
    ui.cloudStatus.classList.remove("is-online", "is-offline");
    ui.cloudStatusText.textContent = "正在检测云端服务…";
  }
  try {
    const response = await fetch("/api/health", {
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("offline");
    const payload = await response.json();
    state.cloudAvailable = Boolean(payload?.ok);
    state.cloudCount = Number(payload?.entries) || 0;
    if (announce) {
      showToast(
        state.cloudAvailable
          ? `云端服务已连接 · ${state.cloudCount} 条记录`
          : "云端服务未连接，本地模式仍可使用",
        state.cloudAvailable ? "success" : "error",
      );
    }
  } catch {
    state.cloudAvailable = false;
    if (announce) showToast("云端服务未连接，本地模式仍可使用", "error");
  } finally {
    clearTimeout(timer);
    updateCloudStatus();
  }
  return state.cloudAvailable;
}

async function loadModeEntries(mode) {
  return mode === "cloud" ? cloudList() : localList();
}

/* ---------- Boot ---------- */

async function init() {
  cacheDom();
  bindEvents();

  state.view = readPref(PREFS.view) === "list" ? "list" : "grid";
  state.sort = ["newest", "oldest", "registration", "recently-added"].includes(
    readPref(PREFS.sort),
  )
    ? readPref(PREFS.sort)
    : "newest";
  ui.sortSelect.value = state.sort;
  applyView();

  await checkCloudHealth();
  const preferredMode = readPref(PREFS.mode) === "cloud" ? "cloud" : "local";
  const initialMode = preferredMode === "cloud" && state.cloudAvailable ? "cloud" : "local";
  if (preferredMode === "cloud" && !state.cloudAvailable) {
    showToast("云端服务暂时离线，已打开本地档案", "error");
  }
  state.mode = initialMode;
  writePref(PREFS.mode, state.mode);

  try {
    state.entries = await loadModeEntries(state.mode);
  } catch (error) {
    if (state.mode === "cloud") {
      state.mode = "local";
      try {
        state.entries = await loadModeEntries("local");
        showToast("云端读取失败，已打开本地档案", "error");
      } catch (localError) {
        state.entries = [];
        showToast(localError.message || "读取本地档案失败", "error");
      }
    } else {
      state.entries = [];
      showToast(error.message || "读取档案失败", "error");
    }
  }

  syncStorageUI();
  renderAll();
  switchView(location.hash === "#stats" ? "stats" : "archive", { scroll: false });
  document.body.classList.add("is-ready");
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
  ui.airlineField = $("airlineField");
  ui.airlineCode = $("airlineCode");
  ui.airlineNameHint = $("airlineNameHint");
  ui.airlineSuggest = $("airlineSuggest");
  ui.airlineSuggestList = $("airlineSuggestList");
  ui.liveryChoiceButtons = [...ui.entryDialog.querySelectorAll("[data-livery-choice]")];
  ui.liveryNameField = $("liveryNameField");
  ui.liveryName = $("liveryName");
  ui.shotAt = $("shotAt");
  ui.shotAtError = $("shotAtError");
  ui.airport = $("airport");
  ui.spotField = $("spot");
  ui.device = $("device");
  ui.lens = $("lens");
  ui.notes = $("notes");
  ui.photoDrop = $("photoDrop");
  ui.photoInput = $("photoInput");
  ui.photoPreview = $("photoPreview");
  ui.photoPlaceholder = $("photoPlaceholder");
  ui.photoLoading = $("photoLoading");
  ui.photoChange = $("photoChange");
  ui.photoFileInfo = $("photoFileInfo");
  ui.removePhoto = $("removePhoto");
  ui.saveEntryBtn = $("saveEntryBtn");
  ui.saveEntryText = $("saveEntryText");
  ui.formStorageText = $("formStorageText");
  ui.formStorageDot = $("formStorageDot");
  ui.formScroll = ui.entryDialog.querySelector(".form-scroll");

  ui.detailDialog = $("detailDialog");
  ui.detailImage = $("detailImage");
  ui.detailPhotoBg = $("detailPhotoBg");
  ui.detailPhotoEmpty = $("detailPhotoEmpty");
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
  ui.openOriginalBtn = $("openOriginalBtn");
  ui.editEntryBtn = $("editEntryBtn");
  ui.deleteEntryBtn = $("deleteEntryBtn");
  ui.detailClose = ui.detailDialog.querySelector(".detail-close");

  ui.dataDialog = $("dataDialog");
  ui.dataCurrentLabel = $("dataCurrentLabel");
  ui.cloudStatus = $("cloudStatus");
  ui.cloudStatusText = $("cloudStatusText");
  ui.refreshCloudBtn = $("refreshCloudBtn");
  ui.dataEntryCount = $("dataEntryCount");
  ui.dataPhotoCount = $("dataPhotoCount");
  ui.dataSize = $("dataSize");
  ui.transferBtn = $("transferBtn");
  ui.transferTitle = $("transferTitle");
  ui.transferCopy = $("transferCopy");
  ui.exportBtn = $("exportBtn");
  ui.importBtn = $("importBtn");
  ui.refreshDataBtn = $("refreshDataBtn");
  ui.removeDemoBtn = $("removeDemoBtn");
  ui.clearAllBtn = $("clearAllBtn");

  ui.confirmDialog = $("confirmDialog");
  ui.confirmTitle = $("confirmTitle");
  ui.confirmMessage = $("confirmMessage");
  ui.confirmCancel = $("confirmCancel");
  ui.confirmOk = $("confirmOk");

  ui.importFile = $("importFile");
  ui.toasts = $("toasts");
  ui.aircraftTypeList = $("aircraftTypeList");
  ui.liveryNameList = $("liveryNameList");
  ui.airportList = $("airportList");
  ui.spotList = $("spotList");
  ui.deviceList = $("deviceList");
}

/* ---------- Rendering ---------- */

function syncStorageUI() {
  document.body.dataset.mode = state.mode;
  const cloud = state.mode === "cloud";
  ui.storagePillText.textContent = cloud ? "云端存储" : "本地存储";
  ui.storagePill.title = cloud
    ? "档案保存在服务端，可切换为本地模式"
    : "档案保存在此浏览器，可切换为云端模式";
  ui.formStorageText.textContent = cloud ? "云端服务" : "本地浏览器";
  ui.footerStorage.textContent = cloud ? "CLOUD ARCHIVE" : "LOCAL ARCHIVE";
  for (const card of ui.dataDialog.querySelectorAll("[data-mode]")) {
    const active = card.dataset.mode === state.mode;
    card.classList.toggle("is-active", active);
    card.setAttribute("aria-pressed", String(active));
  }
}

function renderAll() {
  syncStorageUI();
  renderStats();
  renderHero();
  renderFilterOptions();
  renderDatalists();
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
    ui.featureIndex.textContent = "00 / 00";
    ui.featureReg.textContent = "————";
    ui.featureType.textContent = "还没有档案";
    ui.featureSpot.textContent = "点击记录你的第一架飞机";
    ui.featureDate.textContent = "——";
    ui.featureCard.setAttribute("aria-label", "记录第一架飞机");
    return;
  }

  const photo = safePhoto(latest.photo);
  const typeLine = [
    latest.aircraftType,
    airlineLabel(latest),
    latest.specialLivery ? "彩绘" : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const location = [latest.airport, latest.spot].filter(Boolean).join(" · ");
  const date = dateParts(latest.shotAt);
  ui.featureIndex.textContent = `01 / ${pad(state.entries.length)}`;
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

function fillDatalist(element, values) {
  const unique = [...new Set(values.map((value) => cleanText(value, 160)).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, "zh-CN", { numeric: true }))
    .slice(0, 120);
  element.innerHTML = unique
    .map((value) => `<option value="${escapeAttr(value)}"></option>`)
    .join("");
}

function renderDatalists() {
  fillDatalist(ui.aircraftTypeList, state.entries.map((entry) => entry.aircraftType));
  fillDatalist(ui.liveryNameList, state.entries.map((entry) => entry.liveryName));
  fillDatalist(ui.airportList, state.entries.map((entry) => entry.airport));
  fillDatalist(ui.spotList, state.entries.map((entry) => entry.spot));
  fillDatalist(ui.deviceList, state.entries.map((entry) => entry.device));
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
        <button class="btn btn-ghost" id="emptyImport" type="button">
          <svg class="icon"><use href="#i-upload" /></svg> 导入备份
        </button>`;
    }
  } else {
    ui.emptyState.hidden = true;
    ui.archiveGrid.hidden = false;
    ui.archiveGrid.innerHTML = visible.map(cardMarkup).join("");
  }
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

function updateCloudStatus() {
  if (!ui.cloudStatus) return;
  ui.cloudStatus.classList.toggle("is-online", state.cloudAvailable);
  ui.cloudStatus.classList.toggle("is-offline", !state.cloudAvailable);
  ui.cloudStatusText.textContent = state.cloudAvailable
    ? `云端服务已连接 · ${state.cloudCount} 条记录`
    : "云端服务未连接，本地模式仍可使用";
  const cloudCard = ui.dataDialog.querySelector('[data-mode="cloud"]');
  if (cloudCard) {
    cloudCard.disabled = !state.cloudAvailable || state.busy;
    cloudCard.title = state.cloudAvailable ? "" : "启动 server.mjs 后可用";
  }
}

function renderDataPanel() {
  const total = state.entries.length;
  const photos = state.entries.filter((entry) => Boolean(safePhoto(entry.photo))).length;
  const demos = state.entries.filter((entry) => entry.demo).length;
  const bytes = byteSizeOf(state.entries);
  const cloud = state.mode === "cloud";

  ui.dataCurrentLabel.textContent = `当前：${cloud ? "云端" : "本地"}`;
  ui.dataEntryCount.textContent = String(total);
  ui.dataPhotoCount.textContent = String(photos);
  ui.dataSize.textContent = formatBytes(bytes);
  const sizeLabel = ui.dataSize.previousElementSibling;
  if (sizeLabel) sizeLabel.textContent = "档案体积";
  ui.transferTitle.textContent = cloud ? "下载到本机" : "同步到云端";
  ui.transferCopy.textContent = cloud
    ? "把云端档案复制到本地浏览器"
    : "把本机档案合并到云端服务";
  ui.transferBtn.disabled =
    state.busy || !state.cloudAvailable || total === 0;
  ui.transferBtn.title = state.cloudAvailable ? "" : "云端服务未连接";
  ui.removeDemoBtn.disabled = state.busy || demos === 0;
  ui.clearAllBtn.disabled = state.busy || total === 0;
  ui.refreshCloudBtn.disabled = state.busy;
  ui.refreshDataBtn.disabled = state.busy;
  ui.exportBtn.disabled = state.busy || total === 0;
  ui.importBtn.disabled = state.busy;
  updateCloudStatus();
  for (const card of ui.dataDialog.querySelectorAll("[data-mode]")) {
    const active = card.dataset.mode === state.mode;
    card.classList.toggle("is-active", active);
    card.setAttribute("aria-pressed", String(active));
    if (card.dataset.mode === "cloud") {
      card.disabled = state.busy || !state.cloudAvailable;
    } else {
      card.disabled = state.busy;
    }
  }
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
  const airlines = new Set(
    state.entries
      .map((entry) => entry.airlineCode || entry.airline)
      .filter(Boolean),
  );
  ui.statsTotal.textContent = pad(state.entries.length);
  ui.statsAirportCount.textContent = pad(airports.unique);
  ui.statsSpotCount.textContent = pad(spots.unique);
  ui.statsAirlineCount.textContent = pad(airlines.size);
  renderDistributionChart(
    ui.airportDonut,
    ui.airportLegend,
    ui.airportChartMeta,
    airports,
    "机场",
  );
  renderDistributionChart(ui.spotDonut, ui.spotLegend, ui.spotChartMeta, spots, "机位");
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
}

function closeDialog(dialog) {
  if (!dialog?.open) return;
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
    ? info || (state.pendingPhoto.startsWith("data:") ? "已选择照片" : "现有照片")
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
  const catalog = new Map(AIRLINES.map((airline) => [airline.code, airline.name]));
  for (const entry of state.entries) {
    const code = (entry.airlineCode || airlineCodeForName(entry.airline) || "").toUpperCase();
    if (code && !catalog.has(code)) {
      catalog.set(code, entry.airline || "");
    }
  }
  return [...catalog.entries()]
    .map(([code, name]) => ({ code, name }))
    .sort((a, b) => a.code.localeCompare(b.code, "en", { numeric: true }));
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

function setLiveryChoice(enabled, { focus = false } = {}) {
  state.formSpecialLivery = Boolean(enabled);
  for (const button of ui.liveryChoiceButtons) {
    const active = (button.dataset.liveryChoice === "yes") === state.formSpecialLivery;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  }
  ui.liveryNameField.hidden = !state.formSpecialLivery;
  if (state.formSpecialLivery && focus) {
    setTimeout(() => ui.liveryName.focus({ preventScroll: false }), 60);
  }
}

function openEntryDialog(entry = null) {
  if (detailDialogOpen()) {
    state.returnToDetailId = entry?.id || state.detailId || null;
    ui.detailDialog.close();
  } else {
    state.returnToDetailId = null;
  }

  state.editingId = entry?.id || null;
  state.pendingPhoto = entry?.photo ? safePhoto(entry.photo) : "";
  state.formDirty = false;
  state.photoProcessing = false;
  clearFormErrors();
  hideAirlineSuggestions();
  ui.entryForm.reset();
  ui.photoInput.value = "";
  ui.photoLoading.hidden = true;
  ui.entryForm.querySelector(".form-scroll").scrollTop = 0;

  if (entry) {
    ui.registration.value = entry.registration || "";
    ui.aircraftType.value = entry.aircraftType || "";
    ui.airlineCode.value = (
      entry.airlineCode ||
      airlineCodeForName(entry.airline) ||
      ""
    ).toUpperCase();
    ui.shotAt.value = dateParts(entry.shotAt).iso;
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
    ui.shotAt.value = localDatetimeValue();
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
  if (state.saving) return;
  if (state.photoProcessing) {
    showToast("照片还在处理中，请稍等一秒。", "error");
    return;
  }
  if (state.formDirty) {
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
  hideAirlineSuggestions();
  const returnId = state.returnToDetailId;
  state.returnToDetailId = null;
  closeDialog(ui.entryDialog);
  if (returnId) setTimeout(() => openDetail(returnId), 120);
}

function handleCloseButton(button) {
  const dialog = button.closest("dialog");
  if (!dialog) return;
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
  let dataUrl = canvas.toDataURL("image/jpeg", quality);
  while (dataUrl.length * 0.75 > 1.9 * 1024 * 1024 && quality > 0.58) {
    quality -= 0.07;
    dataUrl = canvas.toDataURL("image/jpeg", quality);
  }
  const approxBytes = Math.round((dataUrl.length - dataUrl.indexOf(",") - 1) * 0.75);
  return { dataUrl, approxBytes, width, height };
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

async function handlePhotoFile(file) {
  if (!file || state.photoProcessing) return;
  state.photoProcessing = true;
  ui.photoLoading.hidden = false;
  ui.photoDrop.setAttribute("aria-busy", "true");
  try {
    const result = await compressImage(file);
    state.pendingPhoto = result.dataUrl;
    markFormDirty();
    renderPhotoState(
      `已压缩 · ${formatBytes(result.approxBytes)} · ${result.width}×${result.height}`,
    );
  } catch (error) {
    showToast(error.message || "照片处理失败", "error");
  } finally {
    state.photoProcessing = false;
    ui.photoLoading.hidden = true;
    ui.photoDrop.removeAttribute("aria-busy");
    ui.photoInput.value = "";
  }
}

async function saveEntry(event) {
  event.preventDefault();
  if (state.saving) return;
  if (state.photoProcessing) {
    showToast("照片还在处理中，请稍等一秒。", "error");
    return;
  }
  clearFormErrors();
  const registration = ui.registration.value.trim().toUpperCase();
  const shotAt = ui.shotAt.value.trim();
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
  const fields = {
    registration,
    aircraftType: ui.aircraftType.value.trim(),
    airline,
    airlineCode,
    shotAt,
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
  try {
    let photo = state.pendingPhoto;
    if (state.mode === "cloud" && photo.startsWith("data:")) {
      ui.saveEntryText.textContent = "上传照片…";
      photo = await cloudUploadPhoto(photo);
    }
    let saved;
    if (existing) {
      const updated = {
        ...existing,
        ...fields,
        photo,
        updatedAt: now,
      };
      if (state.mode === "local") {
        saved = await idbPut(updated).catch((error) => {
          throw friendlyStorageError(error);
        });
        state.entries = state.entries.map((entry) =>
          entry.id === saved.id ? saved : entry,
        );
      } else {
        saved = await cloudUpdate(updated);
        state.entries = state.entries.map((entry) =>
          entry.id === saved.id ? saved : entry,
        );
      }
    } else {
      const candidate = sanitizeEntry({
        ...fields,
        id: uid(),
        photo,
        demo: false,
        createdAt: now,
        updatedAt: now,
      });
      if (!candidate) throw new Error("档案信息不完整，请检查后重试。");
      if (state.mode === "local") {
        saved = await idbPut(candidate).catch((error) => {
          throw friendlyStorageError(error);
        });
      } else {
        saved = await cloudCreate(candidate);
      }
      state.entries.unshift(saved);
    }

    state.formDirty = false;
    const returnId = state.returnToDetailId;
    state.returnToDetailId = null;
    state.editingId = null;
    hideAirlineSuggestions();
    closeDialog(ui.entryDialog);
    renderAll();
    showToast(existing ? "档案已更新" : "已收进档案", "success");
    if (returnId) setTimeout(() => openDetail(returnId), 140);
  } catch (error) {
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
  ui.detailPhotoNo.textContent = pad(state.detailIndex + 1);
  ui.detailPosition.textContent = `${pad(state.detailIndex + 1)} / ${pad(
    state.detailList.length,
  )}`;
  ui.prevEntryBtn.disabled = state.detailIndex <= 0;
  ui.nextEntryBtn.disabled = state.detailIndex >= state.detailList.length - 1;

  if (photo) {
    ui.detailImage.src = photo;
    ui.detailImage.alt = `${entry.registration} ${entry.aircraftType || ""}`.trim();
    ui.detailImage.hidden = false;
    ui.detailPhotoBg.src = photo;
    ui.detailPhotoBg.hidden = false;
    ui.detailPhotoEmpty.hidden = true;
    ui.openOriginalBtn.hidden = false;
  } else {
    ui.detailImage.removeAttribute("src");
    ui.detailImage.alt = "";
    ui.detailImage.hidden = true;
    ui.detailPhotoBg.removeAttribute("src");
    ui.detailPhotoBg.hidden = true;
    ui.detailPhotoEmpty.hidden = false;
    ui.openOriginalBtn.hidden = true;
  }
  ui.detailScroll.scrollTop = 0;
}

function navigateDetail(delta) {
  const next = state.detailIndex + delta;
  if (next < 0 || next >= state.detailList.length) return;
  state.detailIndex = next;
  renderDetail();
}

function openOriginalPhoto(photo) {
  if (!photo.startsWith("data:")) {
    window.open(photo, "_blank", "noopener");
    return;
  }
  try {
    const [header, encoded] = photo.split(",");
    const mime = header.match(/^data:([^;]+)/)?.[1] || "image/jpeg";
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  } catch {
    showToast("无法打开原图，请重新导出备份后查看。", "error");
  }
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
    if (state.mode === "local") {
      await idbDelete(entry.id);
    } else {
      await cloudDelete(entry.id);
    }
    state.entries = state.entries.filter((item) => item.id !== entry.id);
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

async function switchMode(mode) {
  if (state.busy || mode === state.mode) return;
  if (mode === "cloud" && !state.cloudAvailable) {
    showToast("云端服务未连接，请先启动 server.mjs", "error");
    return;
  }
  state.busy = true;
  renderDataPanel();
  try {
    const entries = await loadModeEntries(mode);
    state.mode = mode;
    state.entries = entries;
    state.query = "";
    state.spot = "";
    state.onlyLivery = false;
    ui.searchInput.value = "";
    writePref(PREFS.mode, mode);
    syncStorageUI();
    renderAll();
    showToast(
      mode === "cloud"
        ? `已切换到云端 · ${entries.length} 条档案`
        : `已切换到本地 · ${entries.length} 条档案`,
      "success",
    );
  } catch (error) {
    showToast(error.message || "切换存储位置失败", "error");
  } finally {
    state.busy = false;
    renderDataPanel();
  }
}

function setDataBusy(busy) {
  state.busy = busy;
  renderDataPanel();
}

async function portablePhoto(photo) {
  if (!photo.startsWith("/uploads/")) return photo;
  const response = await fetch(photo, { cache: "no-store" });
  if (!response.ok) throw new Error("云端照片下载失败，请稍后重试。");
  return blobToDataUrl(await response.blob());
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取照片失败"));
    reader.readAsDataURL(blob);
  });
}

async function exportBackup() {
  if (state.busy) return;
  setDataBusy(true);
  try {
    const entries = [];
    for (const entry of state.entries) {
      const next = { ...entry };
      if (state.mode === "cloud" && safePhoto(entry.photo).startsWith("/uploads/")) {
        next.photo = await portablePhoto(entry.photo);
      }
      entries.push(next);
    }
    const payload = {
      app: "AEROLOG",
      version: 1,
      exportedAt: new Date().toISOString(),
      mode: state.mode,
      entries,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const stamp = new Date();
    anchor.href = url;
    anchor.download = `aerolog-backup-${stamp.getFullYear()}${pad(
      stamp.getMonth() + 1,
    )}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`备份已导出 · ${entries.length} 条`, "success");
  } catch (error) {
    showToast(error.message || "导出失败", "error");
  } finally {
    setDataBusy(false);
  }
}

function parseImportPayload(payload) {
  const raw = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.entries)
      ? payload.entries
      : null;
  if (!raw) throw new Error("这个文件不是有效的 AEROLOG 备份。");
  if (raw.length > 10000) throw new Error("备份中的档案数量过多。");
  const map = new Map();
  for (const item of raw) {
    const entry = sanitizeEntry(item);
    if (entry) map.set(entry.id, entry);
  }
  if (!map.size) throw new Error("备份里没有可导入的档案。");
  return [...map.values()];
}

async function importBackupFile(file) {
  if (!file) return;
  if (file.size > 200 * 1024 * 1024) {
    showToast("备份文件不能超过 200MB", "error");
    return;
  }
  let imported;
  try {
    const payload = JSON.parse(await file.text());
    imported = parseImportPayload(payload);
  } catch (error) {
    showToast(error.message || "读取备份失败", "error");
    return;
  }
  const ok = await confirmAction({
    title: `导入 ${imported.length} 条档案？`,
    message:
      "将合并到当前存储位置；如果 ID 相同，会覆盖已有的那一条。导入前可以先导出一份备份。",
    confirmLabel: "导入",
    cancelLabel: "取消",
    danger: false,
  });
  if (!ok) return;

  setDataBusy(true);
  try {
    if (state.mode === "local") {
      const existing = await localRaw();
      const merged = new Map(existing.map((entry) => [entry.id, entry]));
      for (const entry of imported) merged.set(entry.id, entry);
      await idbReplaceAll([...merged.values()]).catch((error) => {
        throw friendlyStorageError(error);
      });
      await idbSetMeta("seeded", true);
      state.entries = await localList();
    } else {
      for (const source of imported) {
        const entry = { ...source };
        if (safePhoto(entry.photo).startsWith("data:")) {
          entry.photo = await cloudUploadPhoto(entry.photo);
        }
        await cloudCreate(entry);
      }
      state.entries = await cloudList();
    }
    renderAll();
    showToast(`已导入 ${imported.length} 条档案`, "success");
  } catch (error) {
    showToast(error.message || "导入失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function mergeEntriesIntoLocal(entries) {
  const existing = await localRaw();
  const merged = new Map(existing.map((entry) => [entry.id, entry]));
  for (const entry of entries) merged.set(entry.id, entry);
  await idbReplaceAll([...merged.values()]);
  await idbSetMeta("seeded", true);
  return [...merged.values()];
}

async function transferData() {
  if (state.busy || !state.cloudAvailable || !state.entries.length) return;
  const cloud = state.mode === "cloud";
  const total = state.entries.length;
  const ok = await confirmAction({
    title: cloud ? "下载云端档案到本机？" : "同步本机档案到云端？",
    message: cloud
      ? `将把云端的 ${total} 条档案合并到当前浏览器。云端数据本身不会改变。`
      : `将把本机的 ${total} 条档案合并到云端。本地数据仍会保留。`,
    confirmLabel: cloud ? "下载到本机" : "同步到云端",
    danger: false,
  });
  if (!ok) return;

  setDataBusy(true);
  try {
    if (!cloud) {
      let done = 0;
      for (const source of state.entries) {
        const entry = { ...source };
        if (safePhoto(entry.photo).startsWith("data:")) {
          entry.photo = await cloudUploadPhoto(entry.photo);
        }
        await cloudCreate(entry);
        done += 1;
        ui.transferCopy.textContent = `正在同步 ${done} / ${total}`;
      }
      await checkCloudHealth();
      showToast(`已同步 ${total} 条档案到云端`, "success");
    } else {
      const source = await cloudList();
      const portable = [];
      let done = 0;
      for (const entry of source) {
        const next = { ...entry };
        if (safePhoto(next.photo).startsWith("/uploads/")) {
          next.photo = await portablePhoto(next.photo);
        }
        portable.push(next);
        done += 1;
        ui.transferCopy.textContent = `正在下载 ${done} / ${source.length}`;
      }
      await mergeEntriesIntoLocal(portable);
      showToast(`已下载 ${portable.length} 条档案到本机`, "success");
    }
  } catch (error) {
    showToast(error.message || "同步失败，请稍后重试", "error");
  } finally {
    setDataBusy(false);
    renderAll();
  }
}

async function refreshData({ silent = false } = {}) {
  if (state.busy) return;
  setDataBusy(true);
  try {
    state.entries = await loadModeEntries(state.mode);
    renderAll();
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
  setDataBusy(true);
  try {
    if (state.mode === "local") {
      const next = state.entries.filter((entry) => !entry.demo);
      await idbReplaceAll(next);
      state.entries = next;
    } else {
      for (const entry of demos) await cloudDelete(entry.id);
      state.entries = await cloudList();
    }
    renderAll();
    showToast(`已移除 ${demos.length} 条示例档案`, "success");
  } catch (error) {
    showToast(error.message || "移除示例失败", "error");
  } finally {
    setDataBusy(false);
  }
}

async function clearAllData() {
  if (state.busy) return;
  const label = state.mode === "cloud" ? "云端" : "本地";
  const ok = await confirmAction({
    title: `清空${label}档案？`,
    message: `当前 ${state.entries.length} 条档案会从${label}存储中永久删除。建议先导出备份。`,
    confirmLabel: "全部清空",
  });
  if (!ok) return;
  setDataBusy(true);
  try {
    if (state.mode === "local") {
      await idbClear();
      await idbSetMeta("seeded", true);
    } else {
      await cloudClear();
    }
    state.entries = [];
    state.query = "";
    state.spot = "";
    state.onlyLivery = false;
    ui.searchInput.value = "";
    renderAll();
    showToast(`${label}档案已清空`, "success");
  } catch (error) {
    showToast(error.message || "清空失败", "error");
  } finally {
    setDataBusy(false);
  }
}

function openDataDialog() {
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
    const emptyImport = event.target.closest("#emptyImport");
    if (emptyImport) {
      ui.importFile.click();
    }
  });

  ui.heroImport.addEventListener("click", () => ui.importFile.click());
  ui.importFile.addEventListener("change", () => {
    const file = ui.importFile.files?.[0];
    ui.importFile.value = "";
    importBackupFile(file);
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
      ui.shotAt.removeAttribute("aria-invalid");
      ui.shotAtError.textContent = "";
    }
    markFormDirty();
  });

  for (const button of ui.liveryChoiceButtons) {
    button.addEventListener("click", () => {
      setLiveryChoice(button.dataset.liveryChoice === "yes", { focus: true });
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

  ui.photoDrop.addEventListener("click", () => {
    if (!state.photoProcessing) ui.photoInput.click();
  });
  ui.photoDrop.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!state.photoProcessing) ui.photoInput.click();
    }
  });
  ui.photoInput.addEventListener("change", () =>
    handlePhotoFile(ui.photoInput.files?.[0]),
  );
  ui.removePhoto.addEventListener("click", () => {
    state.pendingPhoto = "";
    markFormDirty();
    renderPhotoState();
  });
  for (const eventName of ["dragenter", "dragover"]) {
    ui.photoDrop.addEventListener(eventName, (event) => {
      event.preventDefault();
      ui.photoDrop.classList.add("is-dragging");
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
    const file = event.dataTransfer?.files?.[0];
    if (file) handlePhotoFile(file);
  });

  ui.prevEntryBtn.addEventListener("click", () => navigateDetail(-1));
  ui.nextEntryBtn.addEventListener("click", () => navigateDetail(1));
  ui.editEntryBtn.addEventListener("click", editCurrentEntry);
  ui.deleteEntryBtn.addEventListener("click", deleteCurrentEntry);
  ui.openOriginalBtn.addEventListener("click", () => {
    const entry = state.detailList[state.detailIndex];
    const photo = safePhoto(entry?.photo);
    if (photo) openOriginalPhoto(photo);
  });
  ui.detailDialog.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") navigateDetail(-1);
    if (event.key === "ArrowRight") navigateDetail(1);
  });

  for (const card of ui.dataDialog.querySelectorAll("[data-mode]")) {
    card.addEventListener("click", () => switchMode(card.dataset.mode));
  }
  ui.refreshCloudBtn.addEventListener("click", () =>
    checkCloudHealth({ announce: true }).then(() => renderDataPanel()),
  );
  ui.exportBtn.addEventListener("click", exportBackup);
  ui.importBtn.addEventListener("click", () => ui.importFile.click());
  ui.transferBtn.addEventListener("click", transferData);
  ui.refreshDataBtn.addEventListener("click", () => refreshData());
  ui.removeDemoBtn.addEventListener("click", removeDemos);
  ui.clearAllBtn.addEventListener("click", clearAllData);
  ui.clearDemoBtn.addEventListener("click", removeDemos);

  ui.confirmCancel.addEventListener("click", () => resolveConfirm(false));
  ui.confirmOk.addEventListener("click", () => resolveConfirm(true));
  ui.confirmDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    resolveConfirm(false);
  });
  ui.confirmDialog.addEventListener("click", (event) => {
    if (event.target === ui.confirmDialog) resolveConfirm(false);
  });

  ui.entryDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestCloseEntryDialog();
  });
  for (const dialog of [ui.entryDialog, ui.detailDialog, ui.dataDialog]) {
    dialog.addEventListener("click", (event) => {
      if (event.target !== dialog) return;
      if (dialog === ui.entryDialog) requestCloseEntryDialog();
      else closeDialog(dialog);
    });
    dialog.addEventListener("close", syncBodyLock);
  }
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
        ui.openOriginalBtn.hidden = true;
      } else if (image.closest(".card-media")) {
        image.hidden = true;
      }
    },
    true,
  );

  window.addEventListener("beforeunload", (event) => {
    if (state.formDirty || state.saving) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

/* Start */
init().catch((error) => {
  console.error(error);
  showToast(error.message || "应用启动失败", "error");
});
