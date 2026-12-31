/* AEROLOG diagnostics: a small, local-only event ring buffer.
   Capture lifecycle, dialog and file-picker events so device-specific
   failures can be inspected after the fact. No photo contents are logged. */

export const APP_VERSION = "1.7.3";

const STORAGE_KEY = "aerolog.diagnostics.v1";
const MAX_LINES = 320;
const MAX_LINE_LENGTH = 900;

let lines = loadLines();
let uiBound = false;

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

function localTimestamp(date = new Date()) {
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const absolute = Math.abs(offset);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(absolute / 60))}:${pad(absolute % 60)}`;
}

function loadLines() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((line) => typeof line === "string").slice(-MAX_LINES)
      : [];
  } catch {
    return [];
  }
}

function saveLines() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(lines));
    return true;
  } catch {
    return false;
  }
}

function cleanData(data) {
  if (!data) return null;
  try {
    const result = JSON.parse(JSON.stringify(data));
    return result && typeof result === "object" && !Array.isArray(result) ? result : null;
  } catch {
    return { note: "details not serializable" };
  }
}

/** Append one local diagnostic line. Safe to call from any event handler. */
export function diag(name, data = null) {
  try {
    const now = new Date();
    const uptime = Math.round((typeof performance !== "undefined" ? performance.now() : 0) * 10) / 10;
    const details = cleanData(data);
    let line = `${localTimestamp(now)} +${uptime}ms [v${APP_VERSION}] ${name}`;
    if (details && Object.keys(details).length) line += ` ${JSON.stringify(details)}`;
    if (line.length > MAX_LINE_LENGTH) line = `${line.slice(0, MAX_LINE_LENGTH)}…`;
    lines.push(line);
    if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
    saveLines();
    refreshPanel();
  } catch {
    /* diagnostics must never affect the application */
  }
  return true;
}

function stackFrames(error = new Error(), limit = 5) {
  return String(error?.stack || "")
    .split("\n")
    .slice(1, limit + 1)
    .map((line) => line.trim())
    .join(" | ");
}

function activeDialogInfo() {
  return [...document.querySelectorAll("dialog[open]")].map((dialog) => dialog.id || "(no id)");
}

export function activeElementInfo() {
  const element = document.activeElement;
  if (!element) return "";
  return `${element.tagName?.toLowerCase() || "?"}${element.id ? `#${element.id}` : ""}`;
}

function elementInfo(element) {
  if (!element) return "";
  return `${element.tagName?.toLowerCase() || "?"}${element.id ? `#${element.id}` : ""}`;
}

function displayState() {
  const standalone = window.matchMedia("(display-mode: standalone)").matches;
  return {
    standalone,
    iosStandalone: navigator.standalone === true,
    displayMode: standalone ? "standalone" : "browser",
    visibility: document.visibilityState,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
    active: activeElementInfo(),
  };
}

const bootDetails = {
  version: APP_VERSION,
  ua: navigator.userAgent,
  brands: (navigator.userAgentData?.brands || []).map((brand) => `${brand.brand} ${brand.version}`),
  platform: navigator.platform || "",
  screen: `${screen.width}x${screen.height}@${window.devicePixelRatio || 1}`,
  standalone: window.matchMedia("(display-mode: standalone)").matches,
  iosStandalone: navigator.standalone === true,
  touch: navigator.maxTouchPoints || 0,
  language: navigator.language || "",
  online: navigator.onLine,
  secure: window.isSecureContext,
  swController: navigator.serviceWorker?.controller?.scriptURL || "",
  href: `${location.pathname}${location.search}`,
  referrer: document.referrer || "",
};
if (!lines.some((line) => line.includes(" app:boot "))) diag("app:boot", bootDetails);

/* ---------- Lifecycle and errors (read-only observation) ---------- */

window.addEventListener("error", (event) => {
  if (event.target instanceof HTMLImageElement) {
    diag("media:image-error", { id: event.target.id || "", src: String(event.target.currentSrc || "").slice(0, 160) });
    return;
  }
  diag("error:window", {
    message: String(event.message || "").slice(0, 300),
    source: String(event.filename || "").slice(-120),
    line: event.lineno,
    column: event.colno,
    stack: stackFrames(event.error, 4),
  });
});

window.addEventListener("unhandledrejection", (event) => {
  const reason = event.reason;
  diag("error:unhandled-rejection", {
    message: String(reason?.message || reason || "").slice(0, 300),
    name: String(reason?.name || ""),
    stack: stackFrames(reason, 4),
  });
});

for (const [target, eventName] of [
  [document, "visibilitychange"],
  [window, "blur"],
  [window, "focus"],
  [window, "pageshow"],
  [window, "pagehide"],
  [window, "beforeunload"],
  [window, "online"],
  [window, "offline"],
  [document, "freeze"],
  [document, "resume"],
]) {
  target.addEventListener(eventName, (event) => {
    const data = displayState();
    if (eventName === "pageshow" || eventName === "pagehide") data.persisted = Boolean(event.persisted);
    if (eventName === "visibilitychange") data.visibility = document.visibilityState;
    diag(`life:${eventName}`, data);
  });
}

window.addEventListener("hashchange", () => diag("life:hashchange", { hash: location.hash }));
window.addEventListener("popstate", () => diag("life:popstate", { path: location.pathname + location.search }));

/* ---------- Dialog observation ---------- */

export function trackDialog(dialog) {
  if (!dialog || dialog.dataset.diagTracked === "1") return;
  dialog.dataset.diagTracked = "1";
  dialog.addEventListener(
    "cancel",
    (event) => {
      const ownEvent = event.target === dialog;
      diag(ownEvent ? "dialog:cancel" : "dialog:descendant-cancel", {
        dialog: dialog.id || "(no id)",
        target: elementInfo(event.target),
        cancelable: event.cancelable,
        isTrusted: event.isTrusted,
        returnValue: event.returnValue,
        openDialogs: activeDialogInfo(),
        ...displayState(),
      });
    },
    true,
  );
  dialog.addEventListener("close", (event) => {
    diag("dialog:close-event", {
      dialog: dialog.id || "(no id)",
      target: elementInfo(event.target),
      isTrusted: event.isTrusted,
      returnValue: event.returnValue,
      openDialogs: activeDialogInfo(),
      ...displayState(),
    });
  });
}

export function logDialogOpen(dialog) {
  diag("dialog:open", {
    dialog: dialog?.id || "(no id)",
    openDialogs: activeDialogInfo(),
    ...displayState(),
  });
}

export function logDialogClose(dialog, reason = "") {
  diag("dialog:close-programmatic", {
    dialog: dialog?.id || "(no id)",
    reason,
    openDialogs: activeDialogInfo(),
    stack: stackFrames(new Error(), 4),
  });
}

/* ---------- File picker observation ---------- */

function fileSummary(file) {
  const name = String(file?.name || "");
  const extension = name.includes(".") ? name.split(".").pop().slice(0, 12) : "";
  return {
    type: String(file?.type || "(empty)").slice(0, 60),
    ext: extension,
    size: Number(file?.size || 0),
  };
}

export function trackFileInput(kind, input) {
  if (!input || input.dataset.diagTracked === "1") return;
  input.dataset.diagTracked = "1";
  input.addEventListener("click", (event) => {
    diag("picker:input-click", {
      kind,
      isTrusted: event.isTrusted,
      hidden: input.hidden,
      display: getComputedStyle(input).display,
      openDialogs: activeDialogInfo(),
      ...displayState(),
    });
  });
  input.addEventListener("cancel", (event) => {
    diag("picker:input-cancel", {
      kind,
      isTrusted: event.isTrusted,
      openDialogs: activeDialogInfo(),
      ...displayState(),
    });
  });
  input.addEventListener("change", () => {
    const files = [...(input.files || [])];
    diag("picker:input-change", {
      kind,
      count: files.length,
      files: files.slice(0, 6).map(fileSummary),
      openDialogs: activeDialogInfo(),
      ...displayState(),
    });
  });
}

/** Keep the native picker call unchanged; only record around it. */
export function requestFilePicker(kind, input) {
  const state = displayState();
  diag("picker:request", {
    kind,
    inputHidden: input.hidden,
    inputDisplay: getComputedStyle(input).display,
    disabled: input.disabled,
    ...state,
  });
  const started = performance.now();
  try {
    input.click();
    diag("picker:click-returned", {
      kind,
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
      ...displayState(),
    });
  } catch (error) {
    diag("picker:click-threw", {
      kind,
      message: String(error?.message || error),
      name: String(error?.name || ""),
      ...displayState(),
    });
    throw error;
  }
}

/* ---------- Read/export/clear API ---------- */

export function getDiagnosticsText() {
  const header = [
    "AEROLOG diagnostics",
    `version=${APP_VERSION}`,
    `exported=${localTimestamp()}`,
    `ua=${navigator.userAgent}`,
    `standalone=${window.matchMedia("(display-mode: standalone)").matches}`,
    `lines=${lines.length}`,
    "---",
  ];
  return `${header.join("\n")}\n${lines.join("\n")}\n`;
}

export function getDiagnosticsLines() {
  return [...lines];
}

export function clearDiagnostics() {
  lines = [];
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  diag("diagnostics:cleared");
}

/* ---------- UI inside the local data dialog ---------- */

function setPanelStatus(message) {
  const node = document.getElementById("diagStatus");
  if (node) node.textContent = message;
}

function refreshPanel() {
  if (!uiBound) return;
  const panel = document.getElementById("diagPanel");
  if (!panel || panel.hidden) return;
  const textarea = document.getElementById("diagText");
  if (!textarea) return;
  textarea.value = getDiagnosticsText();
  textarea.scrollTop = textarea.scrollHeight;
  const count = document.getElementById("diagCount");
  if (count) count.textContent = String(lines.length);
}

function downloadDiagnostics() {
  const blob = new Blob([getDiagnosticsText()], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const stamp = localTimestamp().replace(/\.\d+/, "").replace(/[-:T+]/g, "").slice(0, 16);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `aerolog-diagnostics-${stamp}.txt`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function copyDiagnostics() {
  const textarea = document.getElementById("diagText");
  const text = getDiagnosticsText();
  try {
    await navigator.clipboard.writeText(text);
    setPanelStatus("已复制全部日志，请发给开发者。");
  } catch {
    if (!textarea) return;
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, textarea.value.length);
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    setPanelStatus(ok ? "已复制全部日志，请发给开发者。" : "复制失败，请长按日志文本全选复制，或点“下载”。");
  }
}

export function setupDiagnosticsUI() {
  if (uiBound) return false;
  const toggle = document.getElementById("diagOpenBtn");
  const panel = document.getElementById("diagPanel");
  if (!toggle || !panel) return false;
  uiBound = true;

  toggle.addEventListener("click", () => {
    const willOpen = panel.hidden;
    panel.hidden = !willOpen;
    toggle.textContent = willOpen ? "收起" : "查看日志";
    toggle.setAttribute("aria-expanded", String(willOpen));
    diag("diagnostics:panel", { open: willOpen });
    if (willOpen) {
      refreshPanel();
      panel.scrollIntoView({ block: "nearest" });
    }
  });

  document.getElementById("diagRefreshBtn")?.addEventListener("click", () => {
    refreshPanel();
    setPanelStatus("已刷新。");
  });
  document.getElementById("diagCopyBtn")?.addEventListener("click", () => {
    void copyDiagnostics();
    diag("diagnostics:copy");
  });
  document.getElementById("diagDownloadBtn")?.addEventListener("click", () => {
    downloadDiagnostics();
    diag("diagnostics:download");
    setPanelStatus("已生成 .txt 文件；如果浏览器没有弹出下载，可复制文本或截图。");
  });
  document.getElementById("diagClearBtn")?.addEventListener("click", () => {
    clearDiagnostics();
    setPanelStatus("日志已清空。");
  });

  refreshPanel();
  return true;
}

export function logDiagnosticsReady(extra = {}) {
  diag("app:ready", {
    ...extra,
    ...displayState(),
    dialogCount: document.querySelectorAll("dialog").length,
  });
}

void setupDiagnosticsUI;
