import { APP_VERSION } from "../shared/version";

/**
 * Deteta versões novas comparando o número desta app com o do servidor,
 * e atualiza com um toque através do service worker.
 */
export class Updater {
  available = false;
  latest: string | null = null;
  lastCheck: Date | null = null;
  onChange: () => void = () => {};
  private reg: ServiceWorkerRegistration | null = null;

  async register() {
    if (!("serviceWorker" in navigator) || import.meta.env.DEV) return;
    try {
      this.reg = await navigator.serviceWorker.register("/sw.js");
    } catch (err) {
      console.warn("service worker", err);
    }
  }

  startChecking() {
    void this.check();
    setInterval(() => void this.check(), 30 * 60 * 1000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void this.check();
    });
  }

  /** Devolve true se houver versão nova. */
  async check(): Promise<boolean> {
    try {
      const res = await fetch("/api/version", { cache: "no-store" });
      const { version } = (await res.json()) as { version: string };
      this.latest = version;
      this.lastCheck = new Date();
      this.available = version !== APP_VERSION;
      if (this.available) void this.reg?.update().catch(() => {});
      this.onChange();
      return this.available;
    } catch {
      return this.available;
    }
  }

  async apply() {
    const reg = this.reg ?? (await navigator.serviceWorker?.getRegistration());
    if (reg) {
      await reg.update().catch(() => {});
      const waiting = reg.waiting ?? (await waitForInstalled(reg));
      if (waiting) {
        const reloaded = new Promise<void>((resolve) =>
          navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true }),
        );
        waiting.postMessage("ativar");
        await Promise.race([reloaded, delay(4000)]);
      }
    }
    location.reload();
  }
}

function waitForInstalled(reg: ServiceWorkerRegistration): Promise<ServiceWorker | null> {
  const installing = reg.installing;
  if (!installing) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = () => resolve(reg.waiting);
    installing.addEventListener("statechange", () => {
      if (installing.state === "installed" || installing.state === "redundant") done();
    });
    setTimeout(done, 8000);
  });
}

function delay(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
