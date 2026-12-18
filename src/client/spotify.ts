/**
 * Spotify a tocar dentro da app (Web Playback SDK), para a música e as vozes do grupo
 * saírem da mesma app: no iPhone, quando o site usa o microfone, o Spotify de fora pára.
 *
 * Início de sessão com PKCE (sem segredo no servidor). O Spotify devolve o código ao
 * nosso servidor (/api/spotify/callback) e a app vai lá buscá-lo, porque no iPhone a
 * janela de início de sessão não partilha a memória da app instalada.
 *
 * Precisa de Spotify Premium. Em modo de desenvolvimento, o Spotify só aceita as contas
 * que o dono da app autorizou no painel (máximo 5).
 */

const SCOPES = [
  "streaming",
  "user-read-email",
  "user-read-private",
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-recently-played",
].join(" ");
const KEY_TOKENS = "gde.spotify";
const KEY_PENDING = "gde.spotify.pendente";
const SDK_URL = "https://sdk.scdn.co/spotify-player.js";
/** Espera depois de a pessoa acabar de falar, antes de a música voltar. */
const RESUME_AFTER_MS = 1500;
const DUCK_VOLUME = 0.12;

interface Tokens {
  access: string;
  refresh: string;
  expiresAt: number;
}

interface Pending {
  state: string;
  verifier: string;
  at: number;
}

export type SpotifyStatus = "off" | "unconfigured" | "waiting" | "starting" | "ready" | "error";

// Tipos mínimos do SDK.
interface SdkTrack {
  name: string;
  artists: { name: string }[];
}
interface SdkState {
  paused: boolean;
  track_window: { current_track: SdkTrack | null };
}
interface SdkPlayer {
  connect(): Promise<boolean>;
  disconnect(): void;
  addListener(event: string, cb: (arg: never) => void): boolean;
  togglePlay(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  nextTrack(): Promise<void>;
  previousTrack(): Promise<void>;
  setVolume(v: number): Promise<void>;
  activateElement(): Promise<void>;
}
declare global {
  interface Window {
    onSpotifyWebPlaybackSDKReady?: () => void;
    Spotify?: { Player: new (opts: { name: string; getOAuthToken: (cb: (t: string) => void) => void; volume?: number }) => SdkPlayer };
  }
}

function read<T>(key: string): T | null {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // sem espaço / modo privado
  }
}

function randomString(bytes: number) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function challengeFor(verifier: string) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(d))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const isIOS =
  /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

export class SpotifyLink {
  clientId: string | null = null;
  status: SpotifyStatus = "off";
  message: string | null = null;
  track: string | null = null;
  paused = true;
  ducked = false;
  onChange: () => void = () => {};

  private player: SdkPlayer | null = null;
  private deviceId: string | null = null;
  private pollTimer: number | null = null;
  private resumeTimer: number | null = null;
  private pausedByUs = false;
  private speaking = false;
  private clipUntil = 0;
  private volume = 0.8;

  get redirectUri() {
    return `${location.origin}/api/spotify/callback`;
  }

  get connected() {
    return !!read<Tokens>(KEY_TOKENS);
  }

  /** Lê o Client ID do servidor e, se já houver sessão, prepara o leitor. */
  async init() {
    try {
      const r = await fetch("/api/config", { cache: "no-store" });
      this.clientId = ((await r.json()) as { spotifyClientId: string | null }).spotifyClientId;
    } catch {
      this.clientId = null;
    }
    if (!this.clientId) {
      this.set("unconfigured");
      return;
    }
    void this.prepare();
    if (read<Pending>(KEY_PENDING)) this.startPolling();
    else if (this.connected) this.set("starting");
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible" && read<Pending>(KEY_PENDING)) void this.claim();
    });
  }

  private set(status: SpotifyStatus, message: string | null = null) {
    this.status = status;
    this.message = message;
    this.onChange();
  }

  private prepared: { state: string; verifier: string; challenge: string } | null = null;

  /** Prepara o pedido antes do toque: o iPhone só abre janelas logo a seguir a um toque. */
  async prepare() {
    if (this.prepared || !this.clientId) return;
    const verifier = randomString(48);
    this.prepared = { verifier, state: randomString(32), challenge: await challengeFor(verifier) };
  }

  /** Abre a página do Spotify para autorizar (chamar dentro de um toque). */
  login() {
    const p = this.prepared;
    if (!this.clientId || !p) return;
    this.prepared = null;
    write(KEY_PENDING, { state: p.state, verifier: p.verifier, at: Date.now() } satisfies Pending);
    const params = new URLSearchParams({
      client_id: this.clientId,
      response_type: "code",
      redirect_uri: this.redirectUri,
      code_challenge_method: "S256",
      code_challenge: p.challenge,
      scope: SCOPES,
      state: p.state,
    });
    const url = `https://accounts.spotify.com/authorize?${params}`;
    // Numa janela à parte: a app fica aberta e vai buscar o código sozinha.
    if (!window.open(url, "_blank")) location.href = url;
    this.startPolling();
  }

  private startPolling() {
    this.set("waiting");
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(() => void this.claim(), 2000);
  }

  private stopPolling() {
    if (this.pollTimer !== null) clearInterval(this.pollTimer);
    this.pollTimer = null;
  }

  cancelLogin() {
    this.stopPolling();
    void this.prepare();
    write(KEY_PENDING, null);
    this.set(this.connected ? "starting" : "off");
  }

  private claiming = false;

  private async claim() {
    const pending = read<Pending>(KEY_PENDING);
    if (!pending || this.claiming) return;
    if (Date.now() - pending.at > 10 * 60 * 1000) {
      this.cancelLogin();
      return;
    }
    this.claiming = true;
    try {
      const r = await fetch("/api/spotify/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ state: pending.state }),
      });
      const { code } = (await r.json()) as { code: string | null };
      if (!code) return;
      this.stopPolling();
      write(KEY_PENDING, null);
      await this.tokenRequest({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.redirectUri,
        code_verifier: pending.verifier,
      });
      this.set("starting");
    } catch {
      // tenta outra vez no próximo ciclo
    } finally {
      this.claiming = false;
    }
  }

  private async tokenRequest(body: Record<string, string>) {
    const r = await fetch("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...body, client_id: this.clientId ?? "" }),
    });
    if (!r.ok) {
      if (body.grant_type === "refresh_token") this.logout("A sessão do Spotify terminou. Liga outra vez.");
      throw new Error(`token ${r.status}`);
    }
    const t = (await r.json()) as { access_token: string; refresh_token?: string; expires_in: number };
    const prev = read<Tokens>(KEY_TOKENS);
    const tokens: Tokens = {
      access: t.access_token,
      refresh: t.refresh_token ?? prev?.refresh ?? "",
      expiresAt: Date.now() + t.expires_in * 1000,
    };
    write(KEY_TOKENS, tokens);
    return tokens.access;
  }

  private refreshing: Promise<string> | null = null;

  async token(): Promise<string> {
    const t = read<Tokens>(KEY_TOKENS);
    if (!t) throw new Error("sem sessão");
    if (t.expiresAt - Date.now() > 60_000) return t.access;
    this.refreshing ??= this.tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh }).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  logout(message: string | null = null) {
    this.player?.disconnect();
    this.player = null;
    this.deviceId = null;
    this.track = null;
    this.paused = true;
    write(KEY_TOKENS, null);
    write(KEY_PENDING, null);
    this.stopPolling();
    this.set(this.clientId ? "off" : "unconfigured", message);
    void this.prepare();
  }

  private sdk: Promise<void> | null = null;

  private loadSdk() {
    this.sdk ??= new Promise<void>((resolve, reject) => {
      if (window.Spotify) return resolve();
      window.onSpotifyWebPlaybackSDKReady = () => resolve();
      const s = document.createElement("script");
      s.src = SDK_URL;
      s.async = true;
      s.onerror = () => {
        this.sdk = null;
        reject(new Error("sdk"));
      };
      document.head.append(s);
    });
    return this.sdk;
  }

  /** Liga o leitor (chamar dentro de um toque, para o iPhone deixar tocar). */
  async start() {
    if (!this.connected) return;
    if (this.player) {
      await this.player.activateElement().catch(() => {});
      return;
    }
    this.set("starting");
    try {
      await this.loadSdk();
    } catch {
      this.set("error", "Não consegui carregar o leitor do Spotify. Verifica a rede.");
      return;
    }
    const player = new window.Spotify!.Player({
      name: "Guardiões da Estrada",
      getOAuthToken: (cb) => void this.token().then(cb, () => {}),
      volume: this.volume,
    });
    this.player = player;
    player.addListener("ready", (({ device_id }: { device_id: string }) => {
      this.deviceId = device_id;
      this.set("ready");
    }) as (arg: never) => void);
    player.addListener("not_ready", (() => {
      this.deviceId = null;
      this.set("starting");
    }) as (arg: never) => void);
    player.addListener("player_state_changed", ((state: SdkState | null) => {
      const t = state?.track_window.current_track;
      this.track = t ? `${t.name} · ${t.artists.map((a) => a.name).join(", ")}` : null;
      this.paused = state?.paused ?? true;
      this.onChange();
    }) as (arg: never) => void);
    const fail = (msg: string) => (() => this.set("error", msg)) as (arg: never) => void;
    player.addListener("initialization_error", fail("Este telemóvel não consegue tocar o Spotify dentro da app."));
    player.addListener("authentication_error", (() => this.logout("A sessão do Spotify terminou. Liga outra vez.")) as (arg: never) => void);
    player.addListener(
      "account_error",
      fail("O Spotify só deixa tocar dentro da app com Premium, e a conta tem de estar autorizada pelo Hugo."),
    );
    player.addListener("playback_error", fail("O Spotify não conseguiu tocar esta música."));
    await player.activateElement().catch(() => {});
    await player.connect();
  }

  private async api(path: string, init: RequestInit = {}) {
    const r = await fetch(`https://api.spotify.com/v1${path}`, {
      ...init,
      headers: { authorization: `Bearer ${await this.token()}`, "content-type": "application/json" },
    });
    return r;
  }

  /** Passa a música para dentro da app (continua o que estava a tocar, ou o último que ouviste). */
  async playHere() {
    if (!this.deviceId) return;
    await this.player?.activateElement().catch(() => {});
    let r = await this.api("/me/player", { method: "PUT", body: JSON.stringify({ device_ids: [this.deviceId], play: true }) });
    if (r.status === 404 || r.status === 400) {
      const recent = await this.api("/me/player/recently-played?limit=1");
      const item = recent.ok
        ? ((await recent.json()) as { items?: { track: { uri: string }; context: { uri: string } | null }[] }).items?.[0]
        : undefined;
      const body = item?.context?.uri ? { context_uri: item.context.uri } : item ? { uris: [item.track.uri] } : {};
      r = await this.api(`/me/player/play?device_id=${encodeURIComponent(this.deviceId)}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
    }
    if (!r.ok && r.status !== 204) this.set("error", "Abre o Spotify, põe uma música a tocar e tenta outra vez.");
    else this.set("ready");
  }

  async toggle() {
    if (!this.player) return;
    await this.player.activateElement().catch(() => {});
    if (!this.track) return this.playHere();
    this.pausedByUs = false;
    await this.player.togglePlay();
  }

  next() {
    return this.player?.nextTrack();
  }

  prev() {
    return this.player?.previousTrack();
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
      if (!this.ducked) this.duck(true);
    } else if (this.ducked && this.resumeTimer === null) {
      this.resumeTimer = window.setTimeout(() => {
        this.resumeTimer = null;
        this.duck(false);
      }, RESUME_AFTER_MS);
    }
  }

  private duck(on: boolean) {
    this.ducked = on;
    const p = this.player;
    if (p) {
      if (isIOS) {
        // No iPhone o volume do site não muda: pausa e retoma.
        if (on && !this.paused) {
          this.pausedByUs = true;
          void p.pause();
        } else if (!on && this.pausedByUs) {
          this.pausedByUs = false;
          void p.resume();
        }
      } else {
        void p.setVolume(on ? this.volume * DUCK_VOLUME : this.volume);
      }
    }
    this.onChange();
  }

  /** Ao sair do canal: a música pára. */
  stopPlayback() {
    this.speaking = false;
    this.ducked = false;
    this.pausedByUs = false;
    if (this.player && !this.paused) void this.player.pause();
  }
}
