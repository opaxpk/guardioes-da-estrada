import { DurableObject } from "cloudflare:workers";
import {
  MAX_MEMBERS,
  cleanName,
  isAlertKind,
  type Position,
  type ClientMessage,
  type JoinResponse,
  type Member,
  type PublishRequest,
  type RenegotiateRequest,
  type Role,
  type ServerMessage,
  type SubscribeRequest,
  type UnsubscribeRequest,
} from "../shared/protocol";
import { APP_VERSION } from "../shared/version";
import { HttpError, json, readJson, sha256 } from "./http";
import { RealtimeSfu, SfuError, type Sfu } from "./sfu";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  ASSETS: Fetcher;
  SFU_APP_ID?: string;
  SFU_APP_TOKEN?: string;
  /** Só para testes locais: aponta para um servidor de voz falso. */
  SFU_API_BASE?: string;
  CLUB_KEY?: string;
  SPOTIFY: DurableObjectNamespace<import("./spotify").SpotifyRelay>;
  /** Client ID da app no painel do Spotify (é público, não é segredo). */
  SPOTIFY_CLIENT_ID?: string;
}

interface Participant {
  pid: string;
  name: string;
  clientId: string;
  tokenHash: string;
  pubSession: string;
  subSession: string;
  trackName: string | null;
  role: Role;
  guest: boolean;
  joinedAt: number;
}

interface Stored {
  kind: "club" | "guest";
  /** Só para salas de convidados: quando o código deixa de valer. */
  expiresAt: number | null;
  participants: Record<string, Participant>;
}

/** Sem sinal de vida durante este tempo, o membro sai do canal. */
const STALE_MS = 60_000;
const SWEEP_MS = 20_000;

/**
 * Uma sala (canal) por Durable Object: o canal do clube ou um passeio com
 * convidados. Guarda quem está ligado, as sessões no servidor de voz e avisa
 * toda a gente pelo WebSocket quando algo muda.
 */
export class Room extends DurableObject<Env> {
  private data: Stored | null = null;
  // Estado efémero: não é gravado, perde-se se o objeto hibernar.
  private lastSeen = new Map<string, number>();
  private speaking = new Set<string>();
  private muted = new Set<string>();
  /** Última posição de cada membro: só em memória, nunca gravada. */
  private positions = new Map<string, Position>();
  private lastAlert = new Map<string, number>();

  private sfu(): Sfu {
    const { SFU_APP_ID, SFU_APP_TOKEN, SFU_API_BASE } = this.env;
    if (!SFU_APP_ID || !SFU_APP_TOKEN) {
      throw new HttpError(500, "sfu_not_configured", "O servidor de voz ainda não está configurado.");
    }
    return new RealtimeSfu(SFU_APP_ID, SFU_APP_TOKEN, SFU_API_BASE);
  }

  private async load(): Promise<Stored> {
    if (!this.data) {
      this.data = (await this.ctx.storage.get<Stored>("room")) ?? null;
      if (this.data) {
        const now = Date.now();
        for (const pid of Object.keys(this.data.participants)) {
          if (!this.lastSeen.has(pid)) this.lastSeen.set(pid, now);
        }
      }
    }
    return this.data ?? { kind: "club", expiresAt: null, participants: {} };
  }

  private async save(data: Stored) {
    this.data = data;
    await this.ctx.storage.put("room", data);
  }

  // ---------- chamadas do Worker (RPC) ----------

  /** Abre uma sala de convidados até `expiresAt`. Falha se já estiver aberta. */
  async openGuest(expiresAt: number): Promise<boolean> {
    const data = await this.load();
    if (data.kind === "guest" && data.expiresAt && data.expiresAt > Date.now()) {
      return false;
    }
    await this.save({ kind: "guest", expiresAt, participants: {} });
    await this.ctx.storage.setAlarm(expiresAt);
    return true;
  }

  async guestInfo(): Promise<{ open: boolean; expiresAt: number | null }> {
    const data = await this.load();
    const open = data.kind === "guest" && !!data.expiresAt && data.expiresAt > Date.now();
    return { open, expiresAt: open ? data.expiresAt : null };
  }

  // ---------- pedidos HTTP vindos do Worker ----------

  override async fetch(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      const action = url.pathname.split("/").pop() ?? "";
      const roomKind = request.headers.get("x-room-kind") === "guest" ? "guest" : "club";
      const isMember = request.headers.get("x-member") === "1";

      if (action === "join") return json(await this.join(request, roomKind, isMember));
      const me = await this.auth(request);
      switch (action) {
        case "ws":
          return this.acceptSocket(request, me);
        case "publish":
          return json(await this.publish(me, await readJson<PublishRequest>(request)));
        case "subscribe":
          return json(await this.subscribe(me, await readJson<SubscribeRequest>(request)));
        case "renegotiate":
          return json(await this.renegotiate(me, await readJson<RenegotiateRequest>(request)));
        case "unsubscribe":
          return json(await this.unsubscribe(me, await readJson<UnsubscribeRequest>(request)));
        case "leave":
          await this.remove([me.pid]);
          return json({ ok: true });
        default:
          throw new HttpError(404, "not_found", "Pedido desconhecido.");
      }
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.code, message: err.message }, err.status);
      if (err instanceof SfuError) return json({ error: "sfu", message: err.message }, err.status);
      console.error(err);
      return json({ error: "internal", message: "Erro inesperado no servidor." }, 500);
    }
  }

  private async join(request: Request, kind: "club" | "guest", isMember: boolean): Promise<JoinResponse> {
    const body = await readJson<{ name?: unknown; clientId?: unknown; version?: unknown }>(request);
    if (body.version !== APP_VERSION) {
      throw new HttpError(426, "update_required", "Há uma versão nova da app. Atualiza antes de entrar.");
    }
    const name = cleanName(body.name);
    if (!name) throw new HttpError(400, "bad_name", "Escreve a tua alcunha.");
    const clientId = typeof body.clientId === "string" ? body.clientId.slice(0, 64) : "";
    if (!clientId) throw new HttpError(400, "bad_client", "Pedido inválido.");

    const data = await this.load();
    if (kind === "club") {
      if (!isMember) throw new HttpError(403, "not_member", "Só membros dos Guardiões podem entrar no canal do clube.");
      data.kind = "club";
    } else {
      const info = await this.guestInfo();
      if (!info.open) throw new HttpError(404, "code_expired", "Este código não existe ou já expirou.");
    }

    // O mesmo telemóvel a voltar (ex.: depois de perder rede) substitui a entrada antiga.
    const previous = Object.values(data.participants).filter((p) => p.clientId === clientId);
    if (previous.length) await this.remove(previous.map((p) => p.pid), false);

    const current = await this.load();
    if (Object.keys(current.participants).length >= MAX_MEMBERS) {
      throw new HttpError(409, "full", `O canal já tem ${MAX_MEMBERS} pessoas.`);
    }

    const sfu = this.sfu();
    const [pubSession, subSession] = await Promise.all([sfu.newSession(), sfu.newSession()]);
    const pid = `p${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const token = crypto.randomUUID() + crypto.randomUUID();
    const role = previous[0]?.role ?? null;
    current.participants[pid] = {
      pid,
      name,
      clientId,
      tokenHash: await sha256(token),
      pubSession,
      subSession,
      trackName: null,
      role,
      guest: !isMember,
      joinedAt: Date.now(),
    };
    this.lastSeen.set(pid, Date.now());
    await this.save(current);
    await this.ensureSweep();
    this.broadcast();
    return { pid, token, members: this.members(current) };
  }

  private async auth(request: Request): Promise<Participant> {
    const pid = request.headers.get("x-pid") ?? new URL(request.url).searchParams.get("pid") ?? "";
    const token =
      request.headers.get("x-token") ??
      request.headers.get("sec-websocket-protocol")?.split(",").map((s) => s.trim()).find((s) => s.startsWith("t."))?.slice(2) ??
      "";
    const data = await this.load();
    const me = data.participants[pid];
    if (!me || !token || (await sha256(token)) !== me.tokenHash) {
      throw new HttpError(401, "not_in_room", "Já não estás no canal. Entra outra vez.");
    }
    this.lastSeen.set(pid, Date.now());
    return me;
  }

  private async publish(me: Participant, req: PublishRequest) {
    if (req.offer?.type !== "offer" || typeof req.mid !== "string") {
      throw new HttpError(400, "bad_offer", "Pedido inválido.");
    }
    const trackName = `voz-${me.pid}`;
    const answer = await this.sfu().pushTrack(me.pubSession, req.offer, req.mid, trackName);
    const data = await this.load();
    const p = data.participants[me.pid];
    if (p) {
      p.trackName = trackName;
      await this.save(data);
      this.broadcast();
    }
    return { answer };
  }

  private async subscribe(me: Participant, req: SubscribeRequest) {
    const data = await this.load();
    const wanted = (Array.isArray(req.pids) ? req.pids : [])
      .map((pid) => data.participants[pid])
      .filter((p): p is Participant => !!p && !!p.trackName && p.pid !== me.pid);
    if (wanted.length === 0) return { tracks: [], offer: null };
    const result = await this.sfu().pullTracks(
      me.subSession,
      wanted.map((p) => ({ sessionId: p.pubSession, trackName: p.trackName! })),
    );
    const tracks = result.tracks
      .map((t) => ({ pid: wanted.find((p) => p.trackName === t.trackName)?.pid ?? "", mid: t.mid }))
      .filter((t) => t.pid);
    return { tracks, offer: result.offer };
  }

  private async renegotiate(me: Participant, req: RenegotiateRequest) {
    if (req.answer?.type !== "answer") throw new HttpError(400, "bad_answer", "Pedido inválido.");
    await this.sfu().renegotiate(me.subSession, req.answer);
    return { ok: true };
  }

  private async unsubscribe(me: Participant, req: UnsubscribeRequest) {
    const mids = (Array.isArray(req.mids) ? req.mids : []).filter((m) => typeof m === "string");
    const offer = await this.sfu().closeTracks(me.subSession, mids);
    return { offer };
  }

  // ---------- WebSocket ----------

  private acceptSocket(request: Request, me: Participant): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      throw new HttpError(426, "websocket", "Precisa de WebSocket.");
    }
    // Um só WebSocket por membro: fecha os antigos.
    for (const old of this.ctx.getWebSockets(me.pid)) {
      try {
        old.close(4000, "substituído");
      } catch {
        // já fechado
      }
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1], [me.pid]);
    queueMicrotask(() => {
      this.broadcast();
      try {
        pair[1].send(JSON.stringify({ t: "positions", positions: [...this.positions.values()] }));
      } catch {
        // socket já fechado
      }
    });
    const protocol = request.headers.get("sec-websocket-protocol")?.includes("guardioes") ? "guardioes" : undefined;
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: protocol ? { "sec-websocket-protocol": protocol } : {},
    });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const pid = this.ctx.getTags(ws)[0];
    if (!pid || typeof raw !== "string" || raw.length > 1000) return;
    const data = await this.load();
    if (!data.participants[pid]) {
      ws.close(4001, "saiu");
      return;
    }
    this.lastSeen.set(pid, Date.now());
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw) as ClientMessage;
    } catch {
      return;
    }
    switch (msg.t) {
      case "ping":
        ws.send(JSON.stringify({ t: "pong" }));
        return;
      case "speaking":
        if (msg.on) this.speaking.add(pid);
        else this.speaking.delete(pid);
        this.broadcast();
        return;
      case "muted":
        if (msg.on) this.muted.add(pid);
        else this.muted.delete(pid);
        this.broadcast();
        return;
      case "role": {
        const me = data.participants[pid];
        const target = data.participants[msg.pid];
        // Convidados não mudam funções.
        if (!me || me.guest || !target) return;
        const role: Role = msg.role === "batedor" || msg.role === "vassoura" ? msg.role : null;
        if (role) {
          // Só há um batedor e um vassoura de cada vez.
          for (const p of Object.values(data.participants)) if (p.role === role) p.role = null;
        }
        target.role = role;
        await this.save(data);
        this.broadcast();
        return;
      }
      case "pos": {
        const { lat, lng, acc, kmh } = msg;
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return;
        const prev = this.positions.get(pid);
        const now = Date.now();
        if (prev && now - prev.at < 2000) return; // no máximo uma posição a cada 2 s
        const position: Position = {
          pid,
          lat: Math.round(lat * 1e5) / 1e5,
          lng: Math.round(lng * 1e5) / 1e5,
          acc: Number.isFinite(acc) ? Math.min(Math.round(acc), 5000) : 0,
          kmh: typeof kmh === "number" && Number.isFinite(kmh) ? Math.max(0, Math.round(kmh)) : null,
          at: now,
        };
        this.positions.set(pid, position);
        this.send({ t: "pos", position });
        return;
      }
      case "alert": {
        const me = data.participants[pid];
        if (!me || !isAlertKind(msg.kind)) return;
        const now = Date.now();
        if (now - (this.lastAlert.get(pid) ?? 0) < 5000) return;
        this.lastAlert.set(pid, now);
        this.send({ t: "alert", from: me.name, pid, kind: msg.kind });
        return;
      }
      case "attention": {
        const me = data.participants[pid];
        if (!me || me.role !== "batedor") return;
        this.send({ t: "attention", from: me.name });
        return;
      }
    }
  }

  override async webSocketClose(ws: WebSocket) {
    const pid = this.ctx.getTags(ws)[0];
    if (pid) this.speaking.delete(pid);
    // Não sai logo: dá tempo para voltar (túneis, falhas de rede).
    queueMicrotask(() => this.broadcast());
  }

  override async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  // ---------- limpeza ----------

  private async ensureSweep() {
    const current = await this.ctx.storage.getAlarm();
    const next = Date.now() + SWEEP_MS;
    if (!current || current > next) await this.ctx.storage.setAlarm(next);
  }

  override async alarm() {
    const data = await this.load();
    const now = Date.now();
    if (data.kind === "guest" && data.expiresAt && data.expiresAt <= now) {
      // Código expirou: fecha a sala de convidados.
      this.send({ t: "kicked", reason: "O passeio com convidados terminou." });
      for (const ws of this.ctx.getWebSockets()) ws.close(4002, "expirou");
      await this.ctx.storage.deleteAll();
      this.data = null;
      return;
    }
    const stale = Object.keys(data.participants).filter((pid) => {
      const online = this.ctx.getWebSockets(pid).length > 0;
      return !online && now - (this.lastSeen.get(pid) ?? 0) > STALE_MS;
    });
    if (stale.length) await this.remove(stale);
    const left = await this.load();
    if (Object.keys(left.participants).length > 0) {
      await this.ctx.storage.setAlarm(now + SWEEP_MS);
    } else if (left.kind === "guest" && left.expiresAt) {
      await this.ctx.storage.setAlarm(left.expiresAt);
    }
  }

  private async remove(pids: string[], notify = true) {
    const data = await this.load();
    for (const pid of pids) {
      delete data.participants[pid];
      this.lastSeen.delete(pid);
      this.speaking.delete(pid);
      this.muted.delete(pid);
      this.positions.delete(pid);
      this.lastAlert.delete(pid);
      for (const ws of this.ctx.getWebSockets(pid)) {
        try {
          ws.close(4001, "saiu");
        } catch {
          // já fechado
        }
      }
    }
    await this.save(data);
    if (notify) this.broadcast();
  }

  // ---------- difusão ----------

  private members(data: Stored): Member[] {
    return Object.values(data.participants)
      .sort((a, b) => a.joinedAt - b.joinedAt)
      .map((p) => ({
        pid: p.pid,
        name: p.name,
        role: p.role,
        publishing: !!p.trackName,
        speaking: this.speaking.has(p.pid),
        muted: this.muted.has(p.pid),
        online: this.ctx.getWebSockets(p.pid).length > 0,
        guest: p.guest,
      }));
  }

  private broadcast() {
    if (!this.data) return;
    this.send({ t: "members", members: this.members(this.data) });
  }

  private send(msg: ServerMessage) {
    const text = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(text);
      } catch {
        // socket a fechar
      }
    }
  }
}
