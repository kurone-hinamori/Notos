// 電波のない所や、PC とつながらないときでも画面を開けるようにする(作品の中身は、画面の側が端末に保存している)
const CACHE = "notos-1";
const SLOW_MS = 4000;

async function put(request, response) {
  if (response.ok) await (await caches.open(CACHE)).put(request, response.clone());
  return response;
}

/** 画面のファイルをそろえ、古いものを片付ける */
async function refresh(response) {
  const cache = await caches.open(CACHE);
  const html = await response.clone().text();
  const files = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
  if (!files.length) return;
  await Promise.all(files.map(async (f) => (await cache.match(f)) || (await put(f, await fetch(f)))));
  // ファイルがそろってから、入口を新しいものにする(途中で切れても、前の画面が開ける)
  await cache.put("/", response.clone());
  for (const r of await cache.keys()) {
    const path = new URL(r.url).pathname;
    if (path.startsWith("/assets/") && !files.includes(path)) await cache.delete(r);
  }
}

/** まず通信し、遅い・つながらない・PC で Notos が動いていないときは、前に保存したものを返す */
async function networkFirst(event, key, keep) {
  const cached = await (await caches.open(CACHE)).match(key);
  const network = fetch(event.request).then((r) => {
    if (r.ok) event.waitUntil(keep(r.clone()).catch(() => undefined));
    return r.status >= 500 && cached ? cached.clone() : r;
  });
  if (!cached) return network;
  const slow = new Promise((resolve) => setTimeout(() => resolve(cached.clone()), SLOW_MS));
  return Promise.race([network.catch(() => cached.clone()), slow]);
}

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(fetch("/").then((r) => (r.ok ? refresh(r) : undefined)));
});
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin) return;
  if (event.request.mode === "navigate" && url.pathname === "/") event.respondWith(networkFirst(event, "/", refresh));
  else if (url.pathname === "/api/stories") event.respondWith(networkFirst(event, "/api/stories", (r) => put("/api/stories", r)));
  else if (url.pathname.startsWith("/assets/") || url.pathname === "/icon.png")
    event.respondWith(caches.open(CACHE).then(async (c) => (await c.match(url.pathname)) || put(url.pathname, await fetch(event.request))));
});
