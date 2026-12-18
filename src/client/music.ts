/**
 * Leitor de música dentro da app. Um site não manda no Spotify nem na Apple Music,
 * mas manda no som que toca dentro dele: por isso a música toca aqui e baixa
 * (ou para) sozinha quando alguém do grupo fala, e volta depois.
 *
 * As músicas são ficheiros do telemóvel (MP3, M4A, …) guardados no IndexedDB,
 * para continuarem lá no próximo passeio.
 */

export type DuckMode = "baixar" | "parar";

export interface Track {
  id: string;
  name: string;
}

const DB = "gde-musica";
const STORE = "musicas";
/** Volume da música enquanto alguém fala, no modo "baixar". */
const DUCK_LEVEL = 0.12;
/** Espera depois de a pessoa acabar de falar, antes de a música voltar. */
const RESUME_AFTER_MS = 1500;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const req = fn(t.objectStore(STORE));
        t.oncomplete = () => {
          db.close();
          resolve(req.result);
        };
        t.onerror = t.onabort = () => {
          db.close();
          reject(t.error ?? req.error);
        };
      }),
  );
}

function prettyName(file: string) {
  return file.replace(/\.[a-z0-9]{2,4}$/i, "").replace(/[_]+/g, " ").trim() || "Música";
}

export class MusicPlayer {
  tracks: Track[] = [];
  index = 0;
  /** true quando a pessoa quer música (mesmo que esteja parada por alguém estar a falar). */
  wanted = false;
  ducked = false;
  duckMode: DuckMode = "baixar";
  volume = 0.8;
  error: string | null = null;
  onChange: () => void = () => {};

  private el: HTMLAudioElement;
  private url: string | null = null;
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private resumeTimer: number | null = null;
  private clipUntil = 0;
  private speaking = false;

  constructor(private getCtx: () => AudioContext) {
    this.el = document.createElement("audio");
    this.el.setAttribute("playsinline", "");
    this.el.preload = "auto";
    this.el.onended = () => void this.next();
    this.el.onerror = () => {
      if (!this.url) return;
      this.error = "Não consegui tocar esta música. Experimenta MP3 ou M4A.";
      this.onChange();
    };
    this.el.hidden = true;
    document.body.append(this.el);
  }

  get current(): Track | null {
    return this.tracks[this.index] ?? null;
  }

  get playing() {
    return this.wanted && !this.el.paused;
  }

  async init() {
    try {
      const all = await tx<{ id: string; name: string; added: number }[]>("readonly", (s) => s.getAll());
      this.tracks = all.sort((a, b) => a.added - b.added).map(({ id, name }) => ({ id, name }));
    } catch {
      this.tracks = [];
    }
    this.onChange();
  }

  async add(files: FileList | File[]) {
    let n = 0;
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("audio/") && !/\.(mp3|m4a|aac|wav|ogg|opus|flac)$/i.test(file.name)) continue;
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const rec = { id, name: prettyName(file.name), added: Date.now() + n, blob: file };
      try {
        await tx("readwrite", (s) => s.put(rec));
        this.tracks.push({ id, name: rec.name });
        n++;
      } catch {
        this.error = "Sem espaço para guardar mais músicas neste telemóvel.";
        break;
      }
    }
    this.onChange();
    return n;
  }

  async remove(id: string) {
    const i = this.tracks.findIndex((t) => t.id === id);
    if (i < 0) return;
    await tx("readwrite", (s) => s.delete(id)).catch(() => {});
    const wasCurrent = i === this.index;
    this.tracks.splice(i, 1);
    if (i < this.index) this.index--;
    if (wasCurrent) {
      this.stopElement();
      if (this.tracks.length && this.wanted) await this.play(this.index % this.tracks.length);
      else this.wanted = false;
    }
    this.onChange();
  }

  async clear() {
    this.stopElement();
    this.wanted = false;
    this.tracks = [];
    this.index = 0;
    await tx("readwrite", (s) => s.clear()).catch(() => {});
    this.onChange();
  }

  /** Liga o <audio> ao AudioContext: no iPhone o volume do elemento não muda, o do GainNode sim. */
  private route() {
    const ctx = this.getCtx();
    if (this.ctx === ctx && this.gain) return;
    this.ctx = ctx;
    const src = ctx.createMediaElementSource(this.el);
    this.gain = ctx.createGain();
    this.gain.gain.value = this.targetGain();
    src.connect(this.gain).connect(ctx.destination);
  }

  private targetGain() {
    return this.ducked && this.duckMode === "baixar" ? this.volume * DUCK_LEVEL : this.volume;
  }

  private ramp(seconds: number) {
    if (!this.gain || !this.ctx) return;
    const g = this.gain.gain;
    const now = this.ctx.currentTime;
    g.cancelScheduledValues(now);
    g.setValueAtTime(g.value, now);
    g.linearRampToValueAtTime(this.targetGain(), now + seconds);
  }

  private stopElement() {
    this.el.pause();
    this.el.removeAttribute("src");
    this.el.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
  }

  /** Chamar dentro de um toque. */
  async play(i = this.index) {
    if (!this.tracks.length) return;
    this.error = null;
    this.index = ((i % this.tracks.length) + this.tracks.length) % this.tracks.length;
    const track = this.tracks[this.index];
    if (!track) return;
    this.wanted = true;
    this.route();
    void this.ctx?.resume().catch(() => {});
    try {
      const rec = await tx<{ blob: Blob } | undefined>("readonly", (s) => s.get(track.id));
      if (!rec) throw new Error("em falta");
      this.stopElement();
      this.url = URL.createObjectURL(rec.blob);
      this.el.src = this.url;
      this.setMediaInfo(track);
      if (!(this.ducked && this.duckMode === "parar")) await this.el.play();
    } catch {
      this.error = "Não consegui tocar esta música.";
    }
    this.onChange();
  }

  async toggle() {
    if (this.playing) {
      this.wanted = false;
      this.el.pause();
    } else if (this.url && !this.el.ended) {
      this.wanted = true;
      this.route();
      void this.ctx?.resume().catch(() => {});
      if (!(this.ducked && this.duckMode === "parar")) await this.el.play().catch(() => {});
    } else {
      await this.play();
    }
    this.onChange();
  }

  next() {
    return this.play(this.index + 1);
  }

  prev() {
    // Como nos leitores normais: a meio da música volta ao início.
    if (this.el.currentTime > 4) {
      this.el.currentTime = 0;
      return Promise.resolve();
    }
    return this.play(this.index - 1);
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v));
    this.ramp(0.1);
  }

  /** Alguém do grupo está (ou deixou de estar) a falar. */
  setSpeaking(on: boolean) {
    this.speaking = on;
    this.update();
  }

  /** Um aviso falado vai tocar durante `seconds`. */
  duckFor(seconds: number) {
    this.clipUntil = Math.max(this.clipUntil, performance.now() + seconds * 1000);
    this.update();
    window.setTimeout(() => this.update(), seconds * 1000 + 20);
  }

  private update() {
    const busy = this.speaking || performance.now() < this.clipUntil;
    if (busy) {
      if (this.resumeTimer !== null) clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
      if (!this.ducked) this.setDucked(true);
    } else if (this.ducked && this.resumeTimer === null) {
      this.resumeTimer = window.setTimeout(() => {
        this.resumeTimer = null;
        this.setDucked(false);
      }, RESUME_AFTER_MS);
    }
  }

  private setDucked(on: boolean) {
    this.ducked = on;
    if (this.duckMode === "parar") {
      if (on) this.el.pause();
      else if (this.wanted && this.url) void this.el.play().catch(() => {});
      if (this.gain) this.gain.gain.value = this.targetGain();
    } else {
      // Baixa depressa e volta devagar, como nos intercomunicadores.
      this.ramp(on ? 0.25 : 1.2);
    }
    this.onChange();
  }

  private setMediaInfo(track: Track) {
    if (!("mediaSession" in navigator)) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: track.name, artist: "Guardiões da Estrada" });
    } catch {
      // sem MediaMetadata
    }
  }

  stop() {
    this.wanted = false;
    this.el.pause();
    if (this.resumeTimer !== null) clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    this.ducked = false;
    this.speaking = false;
    this.onChange();
  }
}
