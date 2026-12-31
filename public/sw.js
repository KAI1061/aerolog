/* AEROLOG service worker: app-shell precache + offline fallback.
   Bump CACHE_VERSION whenever the precache list or release changes. */
const CACHE_VERSION = "1.7.3";
const CACHE_PREFIX = "aerolog-shell-";
const CACHE_NAME = `${CACHE_PREFIX}${CACHE_VERSION}`;
const SCOPE = self.registration.scope;

const SHELL_FILES = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./assets/favicon.svg",
  "./js/app.js",
  "./js/diagnostics.js",
  "./js/airlines.js",
  "./js/backup.js",
  "./js/catalog.js",
  "./js/samples.js",
  "./vendor/exifr.esm.mjs",
  "./vendor/fflate.esm.mjs",
  "./assets/pwa/icon-192.png",
  "./assets/pwa/icon-512.png",
  "./assets/pwa/maskable-192.png",
  "./assets/pwa/maskable-512.png",
  "./assets/pwa/apple-touch-icon.png",
  "./assets/samples/user-01.jpg",
  "./assets/samples/user-02.jpg",
  "./assets/samples/user-03.jpg",
  "./assets/samples/user-04.jpg",
  "./assets/samples/user-05.jpg",
];

const absolute = (path) => new URL(path, SCOPE).href;
const SHELL_URLS = [...new Set(SHELL_FILES.map(absolute))];
const INDEX_URL = absolute("./index.html");
const ROOT_URL = absolute("./");

async function cacheShell() {
  const cache = await caches.open(CACHE_NAME);
  await cache.addAll(SHELL_URLS);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      await cacheShell();
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

async function navigationResponse(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.ok && response.type === "basic") {
      cache.put(INDEX_URL, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    return (
      (await cache.match(INDEX_URL)) ||
      (await cache.match(ROOT_URL)) ||
      new Response("AEROLOG 当前离线，请联网打开一次后再试。", {
        status: 503,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      })
    );
  }
}

async function assetResponse(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  const network = fetch(request)
    .then((response) => {
      if (response && response.ok && response.type === "basic") {
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    })
    .catch(() => null);

  if (cached) {
    // Stale-while-revalidate: paint immediately, refresh the cache in the background.
    return { response: cached, revalidate: network };
  }
  const live = await network;
  if (live) return { response: live, revalidate: null };
  return {
    response: new Response("", { status: 504, statusText: "Offline" }),
    revalidate: null,
  };
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  const scopeUrl = new URL(SCOPE);
  if (url.origin !== scopeUrl.origin || !url.pathname.startsWith(scopeUrl.pathname)) {
    return;
  }
  if (request.headers.has("range")) return;

  if (request.mode === "navigate") {
    event.respondWith(navigationResponse(request));
    return;
  }

  event.respondWith(
    assetResponse(request).then(({ response, revalidate }) => {
      if (revalidate) {
        event.waitUntil(revalidate.catch(() => null));
      }
      return response;
    }),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});
