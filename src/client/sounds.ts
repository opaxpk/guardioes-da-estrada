export const CLIPS = [
  "paragem",
  "combustivel",
  "perigo",
  "esperem",
  "entrou",
  "saiu",
  "perdeu",
  "voltou",
  "voltaste",
  "perdida",
  "atencao",
] as const;
export type Clip = (typeof CLIPS)[number];

/** Sons curtos e avisos falados. */
export class Sounds {
  private _ctx: AudioContext | null = null;
  spoken = true;

  /** Criado só dentro de um toque: no iPhone, um AudioContext criado antes fica parado. */
  get ctx(): AudioContext {
    if (!this._ctx || this._ctx.state === "closed") this._ctx = new AudioContext();
    return this._ctx;
  }

  /** Chamar dentro de um toque, para o iPhone deixar tocar som. */
  unlock() {
    void this.ctx.resume().catch(() => {});
    void this.preload();
  }

  /**
   * Avisos falados. São gravações (public/voz, voz portuguesa "tugão" do Piper, CC0)
   * tocadas pelo mesmo AudioContext dos bips: no iPhone a voz do sistema
   * (speechSynthesis) fica muda enquanto o microfone está ligado.
   */
  private clips = new Map<Clip, Promise<AudioBuffer | null>>();
  private queueEnd = 0;
  /** Avisa quando um aviso falado vai tocar (segundos até acabar), para a música baixar. */
  onClip: (seconds: number) => void = () => {};

  private load(name: Clip) {
    let p = this.clips.get(name);
    if (!p) {
      p = fetch(`/voz/${name}.mp3`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
        .then((b) => this.ctx.decodeAudioData(b))
        .catch(() => {
          this.clips.delete(name);
          return null;
        });
      this.clips.set(name, p);
    }
    return p;
  }

  preload() {
    return Promise.all(CLIPS.map((c) => this.load(c)));
  }

  /** Toca um aviso falado, em fila (nunca dois ao mesmo tempo). `delay` em segundos. */
  async say(name: Clip, delay = 0) {
    if (!this.spoken) return;
    const buf = await this.load(name);
    if (!buf) return;
    const ctx = this.ctx;
    if (ctx.state !== "running") await ctx.resume().catch(() => {});
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = 1;
    src.connect(g).connect(ctx.destination);
    const at = Math.max(ctx.currentTime + delay, this.queueEnd + 0.15);
    src.start(at);
    this.queueEnd = at + buf.duration;
    this.onClip(this.queueEnd - ctx.currentTime);
  }

  private tone(freq: number, start: number, length: number, gain = 0.25) {
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    const t = this.ctx.currentTime + start;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + length);
    osc.connect(g).connect(this.ctx.destination);
    osc.start(t);
    osc.stop(t + length + 0.05);
  }

  beep() {
    this.tone(880, 0, 0.15);
  }

  /** Sinal do batedor: três notas a subir. */
  attention() {
    this.tone(660, 0, 0.14, 0.35);
    this.tone(880, 0.16, 0.14, 0.35);
    this.tone(1100, 0.32, 0.25, 0.35);
  }
}
