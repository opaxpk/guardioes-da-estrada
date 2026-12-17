// Service worker dos Guardiões. Gerado no build a partir deste modelo:
// a versão e a lista de ficheiros são preenchidas pelo vite.config.ts.
const VERSION = "__VERSION__";
const CACHE = `gde-${VERSION}`;
const FILES = __FILES__;

self.addEventListener("install", (event) => {
  // Fica à espera até a pessoa tocar em "Atualizar" (ou fechar a app de vez).
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("message", (event) => {
  if (event.data === "ativar") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // sempre pela rede
  if (event.request.mode === "navigate") {
    event.respondWith(caches.match("/").then((hit) => hit ?? fetch(event.request)));
    return;
  }
  event.respondWith(caches.match(event.request).then((hit) => hit ?? fetch(event.request)));
});
