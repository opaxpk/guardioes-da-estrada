/** Mantém o ecrã ligado enquanto se está no canal (Screen Wake Lock API). */
export class ScreenAwake {
  private lock: WakeLockSentinel | null = null;
  private wanted = false;

  constructor() {
    document.addEventListener("visibilitychange", () => {
      if (this.wanted && document.visibilityState === "visible") void this.acquire();
    });
  }

  get supported() {
    return "wakeLock" in navigator;
  }

  get active() {
    return !!this.lock && !this.lock.released;
  }

  async on() {
    this.wanted = true;
    await this.acquire();
  }

  async off() {
    this.wanted = false;
    const lock = this.lock;
    this.lock = null;
    await lock?.release().catch(() => {});
  }

  private async acquire() {
    if (!this.supported || this.active) return;
    try {
      this.lock = await navigator.wakeLock.request("screen");
      this.lock.addEventListener("release", () => {
        if (this.wanted && document.visibilityState === "visible") void this.acquire();
      });
    } catch {
      // Recusado (ex.: modo de poupança de bateria). Fica o aviso no ecrã.
    }
  }
}
