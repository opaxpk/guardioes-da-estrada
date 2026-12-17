/** Sons curtos e avisos falados (ex.: "Rui entrou"). */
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
    if ("speechSynthesis" in window) {
      const u = new SpeechSynthesisUtterance(" ");
      u.volume = 0;
      speechSynthesis.speak(u);
    }
  }

  say(text: string) {
    if (!this.spoken || !("speechSynthesis" in window)) return;
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "pt-PT";
    const voice = speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().startsWith("pt-pt"));
    if (voice) u.voice = voice;
    u.rate = 1.05;
    speechSynthesis.speak(u);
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
