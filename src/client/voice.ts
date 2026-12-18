import { api, type Creds } from "./api";
import type { SessionDescription } from "../shared/protocol";

/** "music": como carregar para falar, mas o microfone desliga-se entre toques para o Spotify poder tocar. */
export type VoiceMode = "auto" | "open" | "ptt" | "music";

const ICE: RTCConfiguration = {
  bundlePolicy: "max-bundle",
  iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
};

/** Microfone do capacete, com deteção de voz para só transmitir quando se fala. */
export class Mic {
  stream: MediaStream | null = null;
  private analysisStream: MediaStream | null = null;
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private timer: number | null = null;
  private gateOpenUntil = 0;
  private gate = false;
  private talking = false;
  mode: VoiceMode = "auto";
  /** Sensibilidade: 1 (precisa de falar alto) a 10 (apanha tudo). */
  sensitivity = 5;
  muted = false;
  pttDown = false;
  /** Nível atual de 0 a 1, para o medidor do teste de som. */
  level = 0;
  /** true quando a deteção de voz não funciona e o microfone fica sempre aberto. */
  fallbackOpen = false;
  onSpeakingChange: (on: boolean) => void = () => {};

  get track(): MediaStreamTrack | null {
    return this.stream?.getAudioTracks()[0] ?? null;
  }

  /** Chamado quando o microfone teve de ser ligado outra vez (faixa nova). */
  onTrackChange: (track: MediaStreamTrack) => void = () => {};
  /** Avisa quando o microfone parou e não voltou sozinho (precisa de um toque). */
  onBroken: (broken: boolean) => void = () => {};
  broken = false;
  private recovering: Promise<void> | null = null;
  private visHooked = false;

  async start(ctx: AudioContext): Promise<void> {
    if (this.stream && this.track?.readyState === "live") return;
    this.ctx = ctx;
    await this.acquire();
    if (!this.visHooked) {
      this.visHooked = true;
      // Ao voltar à app (ex.: depois de abrir o Spotify), confirma que o microfone ainda está vivo.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && this.stream) void this.check();
      });
    }
  }

  private async acquire() {
    const ctx = this.ctx!;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
    this.releaseStreams();
    this.stream = stream;
    // No iPhone o AudioContext pode parar quando o microfone liga: tenta retomar.
    await ctx.resume().catch(() => {});
    ctx.onstatechange = () => {
      if (ctx.state !== "running" && ctx.state !== "closed") void ctx.resume().catch(() => {});
    };
    // A deteção de voz ouve uma cópia do microfone: quando a faixa enviada está
    // desligada (ninguém a falar) ela só dá silêncio, e a deteção nunca abriria.
    this.analysisStream = stream.clone();
    const source = ctx.createMediaStreamSource(this.analysisStream);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.2;
    source.connect(this.analyser);
    // O Safari só processa nós ligados à saída: liga-o com volume zero.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    this.analyser.connect(mute).connect(ctx.destination);
    const track = stream.getAudioTracks()[0];
    if (track) {
      // Outra app que usa o som (Spotify, chamada, Siri) pode cortar o microfone ao site.
      track.addEventListener("ended", () => void this.recover());
      track.addEventListener("mute", () => {
        window.setTimeout(() => {
          if (track === this.track && track.muted) void this.recover();
        }, 1500);
      });
    }
    if (this.timer === null) {
      const buf = new Float32Array(this.analyser.fftSize);
      this.timer = window.setInterval(() => this.tick(buf), 50);
    }
  }

  private releaseStreams() {
    this.stream?.getTracks().forEach((t) => t.stop());
    this.analysisStream?.getTracks().forEach((t) => t.stop());
  }

  /** Liga o microfone outra vez a pedido (modo música, ao carregar para falar). */
  async reopen() {
    await this.acquire();
    this.setBroken(false);
    const t = this.track;
    if (t) this.onTrackChange(t);
  }

  /** Desliga o microfone (modo música): sem microfone, o iPhone deixa o Spotify tocar. */
  release() {
    this.releaseStreams();
    this.stream = null;
    this.analysisStream = null;
    this.analyser = null;
    this.gate = false;
    if (this.talking) {
      this.talking = false;
      this.onSpeakingChange(false);
    }
  }

  /** Verifica se o microfone continua a funcionar e, se não, liga-o outra vez. */
  async check() {
    if (!this.stream) return;
    if (this.ctx && this.ctx.state !== "running") await this.ctx.resume().catch(() => {});
    const t = this.track;
    if (!t || t.readyState !== "live" || t.muted) await this.recover();
  }

  /** Liga o microfone outra vez. Dentro de um toque funciona sempre; fora dele, quase sempre. */
  recover(): Promise<void> {
    if (!this.stream && !this.broken) return Promise.resolve();
    this.recovering ??= (async () => {
      try {
        await this.acquire();
        const t = this.track;
        if (t) this.onTrackChange(t);
        this.setBroken(false);
      } catch {
        this.setBroken(true);
      } finally {
        this.recovering = null;
      }
    })();
    return this.recovering;
  }

  private setBroken(b: boolean) {
    if (b === this.broken) return;
    this.broken = b;
    this.onBroken(b);
  }

  get gateOpen() {
    return this.gate;
  }

  get audioState() {
    return this.ctx?.state ?? "sem áudio";
  }

  private tick(buf: Float32Array<ArrayBuffer>) {
    if (!this.analyser) return;
    // Se o AudioContext não está a correr, a deteção de voz não ouve nada:
    // nesse caso o microfone fica aberto para nunca cortar a voz.
    this.fallbackOpen = this.ctx?.state !== "running";
    if (this.fallbackOpen) void this.ctx?.resume().catch(() => {});
    this.analyser.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    const rms = Math.sqrt(sum / buf.length);
    const db = 20 * Math.log10(rms + 1e-8);
    this.level = Math.max(0, Math.min(1, (db + 70) / 60));
    // Sensibilidade 5 ≈ -50 dB; cada ponto muda 3 dB.
    const threshold = -35 - this.sensitivity * 3;
    const now = performance.now();
    if (db > threshold) this.gateOpenUntil = now + 900;
    let open: boolean;
    if (this.muted) open = false;
    else if (this.mode === "open") open = true;
    else if (this.mode === "ptt" || this.mode === "music") open = this.pttDown;
    else open = this.fallbackOpen || now < this.gateOpenUntil;
    if (this.track) this.track.enabled = open;
    this.gate = open;
    // "A falar" para os outros só quando há mesmo voz (no modo sempre aberto o
    // microfone está aberto o tempo todo, mas a música dos outros só deve baixar quando se fala).
    const voice = this.fallbackOpen || now < this.gateOpenUntil;
    const talking = open && (this.mode === "ptt" || this.mode === "music" || voice);
    if (talking !== this.talking) {
      this.talking = talking;
      this.onSpeakingChange(talking);
    }
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.releaseStreams();
    this.stream = null;
    this.broken = false;
    this.analysisStream = null;
    this.analyser = null;
    this.gate = false;
    this.talking = false;
  }
}

/**
 * Elementos <audio> desbloqueados durante um toque do utilizador, para o iPhone
 * deixar tocar as vozes que chegam depois.
 */
export class AudioPool {
  lastError: string | null = null;
  private free: HTMLAudioElement[] = [];
  private used = new Map<string, HTMLAudioElement>();
  private host: HTMLElement;

  constructor() {
    this.host = document.createElement("div");
    this.host.hidden = true;
    document.body.append(this.host);
  }

  /** Chamar dentro de um toque (click). */
  unlock(count = 10) {
    while (this.free.length + this.used.size < count) {
      const el = document.createElement("audio");
      el.autoplay = true;
      el.setAttribute("playsinline", "");
      this.host.append(el);
      el.play().catch(() => {});
      this.free.push(el);
    }
  }

  /** Preferências por pessoa (pelo pid): silenciada e volume de 0 a 1. */
  private prefs = new Map<string, { muted: boolean; volume: number }>();

  pref(key: string) {
    return this.prefs.get(key) ?? { muted: false, volume: 1 };
  }

  setPref(key: string, pref: { muted: boolean; volume: number }) {
    this.prefs.set(key, pref);
    const el = this.used.get(key);
    if (el) this.apply(el, pref);
  }

  /** Muda a chave quando a mesma pessoa volta a entrar com outro pid. */
  movePref(from: string, to: string) {
    const p = this.prefs.get(from);
    if (p) this.prefs.set(to, p);
  }

  private apply(el: HTMLAudioElement, pref: { muted: boolean; volume: number }) {
    el.muted = pref.muted;
    try {
      el.volume = pref.volume; // o iPhone ignora o volume: aí só dá para silenciar
    } catch {
      // ignorado
    }
  }

  attach(key: string, track: MediaStreamTrack) {
    this.detach(key);
    const el = this.free.pop() ?? this.create();
    this.apply(el, this.pref(key));
    el.srcObject = new MediaStream([track]);
    el.play().then(
      () => (this.lastError = null),
      (err: unknown) => (this.lastError = err instanceof Error ? err.name : String(err)),
    );
    this.used.set(key, el);
  }

  detach(key: string) {
    const el = this.used.get(key);
    if (!el) return;
    el.srcObject = null;
    this.used.delete(key);
    this.free.push(el);
  }

  setVolume(volume: number) {
    for (const el of this.used.values()) el.volume = volume;
  }

  clear() {
    for (const key of [...this.used.keys()]) this.detach(key);
  }

  /** Tenta voltar a tocar tudo (chamar dentro de um toque). */
  resumeAll() {
    for (const el of this.used.values()) el.play().catch(() => {});
  }

  get playing() {
    return [...this.used.values()].filter((el) => !el.paused).length;
  }

  get count() {
    return this.used.size;
  }

  private create() {
    const el = document.createElement("audio");
    el.autoplay = true;
    el.setAttribute("playsinline", "");
    this.host.append(el);
    return el;
  }
}

/** Ligações WebRTC ao servidor de voz: uma para enviar, outra para receber. */
export class VoiceLink {
  private pub = new RTCPeerConnection(ICE);
  private sub = new RTCPeerConnection(ICE);
  /** pid → mid da faixa recebida */
  private pulled = new Map<string, string>();
  private midToPid = new Map<string, string>();
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  onFailed: () => void = () => {};

  constructor(
    private readonly creds: Creds,
    private readonly audio: AudioPool,
  ) {
    for (const pc of [this.pub, this.sub]) {
      pc.addEventListener("connectionstatechange", () => {
        if (!this.closed && pc.connectionState === "failed") this.onFailed();
      });
    }
    this.sub.addEventListener("track", (ev) => {
      const mid = ev.transceiver.mid;
      const pid = mid ? this.midToPid.get(mid) : undefined;
      if (pid) this.audio.attach(pid, ev.track);
    });
  }

  private sender: RTCRtpSender | null = null;

  async publish(track: MediaStreamTrack) {
    const tr = this.pub.addTransceiver(track, { direction: "sendonly" });
    this.sender = tr.sender;
    const offer = await this.pub.createOffer();
    await this.pub.setLocalDescription(offer);
    if (!tr.mid) throw new Error("O telemóvel não preparou o microfone.");
    const { answer } = await api.publish(this.creds, desc(this.pub.localDescription!, "offer"), tr.mid);
    await this.pub.setRemoteDescription(answer);
  }

  /** Troca o microfone enviado sem voltar a negociar (ex.: depois de o microfone ser religado). */
  async replaceTrack(track: MediaStreamTrack | null) {
    await this.sender?.replaceTrack(track);
  }

  /** Recebe a voz de quem está em `pids` e larga quem já não está. */
  sync(pids: string[]) {
    this.queue = this.queue.then(() => this.doSync(pids)).catch((err) => {
      console.warn("sync", err);
      if (!this.closed) this.onFailed();
    });
    return this.queue;
  }

  private async doSync(pids: string[]) {
    if (this.closed) return;
    const wanted = new Set(pids);
    const gone = [...this.pulled.entries()].filter(([pid]) => !wanted.has(pid));
    if (gone.length) {
      for (const [pid, mid] of gone) {
        this.pulled.delete(pid);
        this.midToPid.delete(mid);
        this.audio.detach(pid);
      }
      const { offer } = await api.unsubscribe(this.creds, gone.map(([, mid]) => mid));
      if (offer) await this.answer(offer);
    }
    const add = pids.filter((pid) => !this.pulled.has(pid));
    if (add.length === 0) return;
    const res = await api.subscribe(this.creds, add);
    for (const t of res.tracks) {
      this.pulled.set(t.pid, t.mid);
      this.midToPid.set(t.mid, t.pid);
    }
    if (res.offer) await this.answer(res.offer);
    // Faixas que já tinham chegado antes de sabermos o mid.
    for (const tr of this.sub.getTransceivers()) {
      const pid = tr.mid ? this.midToPid.get(tr.mid) : undefined;
      if (pid && tr.receiver.track.readyState === "live" && res.tracks.some((t) => t.pid === pid)) {
        this.audio.attach(pid, tr.receiver.track);
      }
    }
  }

  private async answer(offer: SessionDescription) {
    await this.sub.setRemoteDescription(offer);
    const answer = await this.sub.createAnswer();
    await this.sub.setLocalDescription(answer);
    await api.renegotiate(this.creds, desc(this.sub.localDescription!, "answer"));
  }

  /** Números para o ecrã de diagnóstico. */
  async stats() {
    let sent = 0;
    let received = 0;
    let level = 0;
    (await this.pub.getStats()).forEach((r: { type: string; kind?: string; bytesSent?: number }) => {
      if (r.type === "outbound-rtp" && r.kind === "audio") sent += r.bytesSent ?? 0;
    });
    (await this.sub.getStats()).forEach(
      (r: { type: string; kind?: string; bytesReceived?: number; audioLevel?: number }) => {
        if (r.type === "inbound-rtp" && r.kind === "audio") {
          received += r.bytesReceived ?? 0;
          level = Math.max(level, r.audioLevel ?? 0);
        }
      },
    );
    return {
      pub: this.pub.connectionState,
      sub: this.sub.connectionState,
      sent,
      received,
      level,
      tracks: this.pulled.size,
    };
  }

  close() {
    this.closed = true;
    this.audio.clear();
    this.pub.close();
    this.sub.close();
  }
}

function desc(d: RTCSessionDescription, type: "offer" | "answer"): SessionDescription {
  return { type, sdp: d.sdp };
}
