import { api, ApiError, type Creds } from "./api";
import type { Sounds } from "./sounds";
import { AudioPool, Mic, VoiceLink } from "./voice";
import { type AlertKind, type ClientMessage, type Member, type Position, type Role, type ServerMessage } from "../shared/protocol";

export type Status = "connecting" | "connected" | "reconnecting" | "closed";

export interface SessionOptions {
  room: string;
  name: string;
  clientId: string;
  clubKey: string | null;
  mic: Mic;
  sounds: Sounds;
  audio: AudioPool;
}

/**
 * Uma ida ao canal: entrar, enviar e receber voz, saber quem está, e voltar a
 * entrar sozinho quando a rede falha.
 */
export class ChannelSession {
  status: Status = "connecting";
  members: Member[] = [];
  positions = new Map<string, Position>();
  me: string | null = null;
  error: string | null = null;
  /** Erro definitivo (ex.: código expirado, versão antiga): não volta a tentar. */
  fatal: ApiError | null = null;
  onChange: () => void = () => {};
  onFatal: (err: ApiError) => void = () => {};
  onAlert: (kind: AlertKind, from: string, mine: boolean) => void = () => {};
  onPositions: () => void = () => {};

  private creds: Creds | null = null;
  private ws: WebSocket | null = null;
  private link: VoiceLink | null = null;
  private attempt = 0;
  private retryTimer: number | null = null;
  private pingTimer: number | null = null;
  private stopped = false;
  private everConnected = false;
  private known = new Map<string, boolean>(); // nome → online

  constructor(private readonly o: SessionOptions) {
    o.mic.onSpeakingChange = (on) => this.send({ t: "speaking", on });
    o.mic.onTrackChange = (track) => {
      track.enabled = false;
      void this.link?.replaceTrack(track).catch(() => {});
    };
    window.addEventListener("online", this.onOnline);
  }

  private onOnline = () => {
    if (this.status === "reconnecting") this.retryNow();
  };

  get myRole(): Role {
    return this.members.find((m) => m.pid === this.me)?.role ?? null;
  }

  async start() {
    await this.connect();
  }

  private async connect() {
    if (this.stopped) return;
    this.cleanupLink();
    this.status = this.everConnected ? "reconnecting" : "connecting";
    this.onChange();
    try {
      const joined = await api.join(this.o.room, this.o.name, this.o.clientId, this.o.clubKey);
      if (this.stopped) {
        void api.leave({ room: this.o.room, pid: joined.pid, token: joined.token }).catch(() => {});
        return;
      }
      this.creds = { room: this.o.room, pid: joined.pid, token: joined.token };
      this.me = joined.pid;
      this.members = joined.members;
      await this.openSocket();
      const link = new VoiceLink(this.creds, this.o.audio);
      link.onFailed = () => this.lost();
      this.link = link;
      if (!this.o.mic.track && this.o.mic.mode === "music") await this.o.mic.reopen();
      const track = this.o.mic.track;
      if (!track) throw new Error("Sem microfone.");
      await link.publish(track);
      if (this.o.mic.mode === "music" && !this.o.mic.pttDown) this.dropMic();
      this.syncVoices();
      this.attempt = 0;
      this.error = null;
      if (this.everConnected) void this.o.sounds.say("voltaste");
      this.everConnected = true;
      this.status = "connected";
      this.onChange();
    } catch (err) {
      if (this.stopped) return;
      if (err instanceof ApiError && [403, 404, 409, 426].includes(err.status)) {
        this.fatal = err;
        this.stop(false);
        this.onFatal(err);
        return;
      }
      this.error = err instanceof Error ? err.message : String(err);
      this.lost();
    }
  }

  private openSocket(): Promise<void> {
    const creds = this.creds!;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(api.socketUrl(creds), ["guardioes", `t.${creds.token}`]);
      this.ws = ws;
      const timeout = setTimeout(() => reject(new Error("O canal não respondeu.")), 10_000);
      ws.onopen = () => {
        clearTimeout(timeout);
        this.pingTimer = window.setInterval(() => this.send({ t: "ping" }), 15_000);
        resolve();
      };
      ws.onmessage = (ev) => this.onMessage(ev.data);
      ws.onclose = () => {
        clearTimeout(timeout);
        if (this.ws === ws) {
          reject(new Error("O canal fechou."));
          this.lost();
        }
      };
    });
  }

  /** Modo música: deixa de enviar o microfone e desliga-o. */
  dropMic() {
    this.o.mic.release();
    void this.link?.replaceTrack(null).catch(() => {});
  }

  private onMessage(raw: unknown) {
    if (typeof raw !== "string") return;
    let msg: ServerMessage | { t: "pong" };
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === "members") {
      this.announce(msg.members);
      this.members = msg.members;
      for (const pid of [...this.positions.keys()]) {
        if (!msg.members.some((m) => m.pid === pid)) this.positions.delete(pid);
      }
      this.syncVoices();
      this.onChange();
    } else if (msg.t === "positions") {
      this.positions = new Map(msg.positions.map((p) => [p.pid, p]));
      this.onPositions();
    } else if (msg.t === "pos") {
      this.positions.set(msg.position.pid, msg.position);
      this.onPositions();
    } else if (msg.t === "alert") {
      const mine = msg.pid === this.me;
      this.o.sounds.attention();
      if (!mine) void this.o.sounds.say(msg.kind, 0.6);
      this.onAlert(msg.kind, msg.from, mine);
    } else if (msg.t === "attention") {
      this.o.sounds.attention();
      void this.o.sounds.say("atencao", 0.6);
    } else if (msg.t === "kicked") {
      this.fatal = new ApiError(410, "kicked", msg.reason);
      this.stop(false);
      this.onFatal(this.fatal);
    }
  }

  /** Avisos falados: quem entrou, saiu, perdeu a rede ou voltou. */
  private announce(next: Member[]) {
    const nextByName = new Map(next.filter((m) => m.pid !== this.me).map((m) => [m.name, m.online]));
    if (this.known.size > 0 || this.everConnected) {
      for (const [name, online] of nextByName) {
        const before = this.known.get(name);
        if (before === undefined && online) void this.o.sounds.say("entrou");
        else if (before === true && !online) void this.o.sounds.say("perdeu");
        else if (before === false && online) void this.o.sounds.say("voltou");
      }
      for (const name of this.known.keys()) {
        if (!nextByName.has(name)) void this.o.sounds.say("saiu");
      }
    }
    this.known = nextByName;
  }

  private syncVoices() {
    if (!this.link) return;
    const pids = this.members.filter((m) => m.pid !== this.me && m.publishing).map((m) => m.pid);
    void this.link.sync(pids);
  }

  private lost() {
    if (this.stopped || this.retryTimer !== null) return;
    if (this.status === "connected") {
      void this.o.sounds.say("perdida");
    }
    this.status = this.everConnected ? "reconnecting" : "connecting";
    this.cleanupLink();
    this.onChange();
    const wait = Math.min(10_000, 1000 * 2 ** this.attempt);
    this.attempt++;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, wait);
  }

  retryNow() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.attempt = 0;
    void this.connect();
  }

  private cleanupLink() {
    if (this.pingTimer !== null) clearInterval(this.pingTimer);
    this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // já fechado
    }
    this.link?.close();
    this.link = null;
  }

  stats() {
    return this.link?.stats() ?? Promise.resolve(null);
  }

  send(msg: ClientMessage) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  alert(kind: AlertKind) {
    this.send({ t: "alert", kind });
  }

  sendPosition(fix: { lat: number; lng: number; acc: number; kmh: number | null }) {
    this.send({ t: "pos", ...fix });
  }

  setRole(pid: string, role: Role) {
    this.send({ t: "role", pid, role });
  }

  attention() {
    this.send({ t: "attention" });
  }

  setMuted(on: boolean) {
    this.o.mic.muted = on;
    this.send({ t: "muted", on });
  }

  /** Sair do canal. `notify` avisa o servidor (sair de propósito). */
  stop(notify = true) {
    this.stopped = true;
    window.removeEventListener("online", this.onOnline);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const creds = this.creds;
    this.cleanupLink();
    if (notify && creds) void api.leave(creds).catch(() => {});
    this.status = "closed";
    this.onChange();
  }
}
