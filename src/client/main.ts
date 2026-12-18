import "@fontsource/oswald/latin-500.css";
import "@fontsource/oswald/latin-700.css";
import "./styles.css";
import QRCode from "qrcode";
import { api, ApiError } from "./api";
import { ChannelSession } from "./session";
import { Sounds } from "./sounds";
import { store } from "./store";
import { Updater } from "./update";
import { AudioPool, Mic, type VoiceMode } from "./voice";
import { ScreenAwake } from "./wake";
import { GroupMap } from "./groupmap";
import { Locator, distanceM, formatDistance } from "./location";
import { SpotifyLink } from "./spotify";
import {
  ALERTS,
  CLUB_ROOM,
  cleanName,
  isAlertKind,
  isGuestCode,
  normalizeCode,
  type AlertKind,
  type Member,
  type Role,
} from "../shared/protocol";
import { APP_VERSION, BUILT_AT } from "../shared/version";

type Screen =
  | { name: "welcome" }
  | { name: "home" }
  | { name: "guest"; code: string; expiresAt: number; qr: string }
  | { name: "code"; code: string }
  | { name: "channel" }
  | { name: "settings"; back: Screen };

const app = document.getElementById("app")!;
const sounds = new Sounds();
const mic = new Mic();
const audio = new AudioPool();
const awake = new ScreenAwake();
const updater = new Updater();
const spotify = new SpotifyLink();
spotify.onChange = () => {
  if (screen.name === "channel" || screen.name === "settings") render();
};
sounds.onClip = (sec) => spotify.duckFor(sec);

let screen: Screen = { name: "welcome" };
let session: ChannelSession | null = null;
let notice: string | null = null;
let busy = false;
let roleMenuFor: string | null = null;
let updateMsg: string | null = null;
let meterTimer: number | null = null;
let showDiag = false;
let rideView: "lista" | "mapa" = "lista";
const groupMap = new GroupMap();
const locator = new Locator();
let toast: { text: string; until: number } | null = null;
let toastTimer: number | null = null;
/** Volume e silêncio por pessoa, guardados pelo nome (o pid muda ao voltar a entrar). */
const voicePrefs = new Map<string, { muted: boolean; volume: number }>();
let diagTimer: number | null = null;

const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone =
  window.matchMedia("(display-mode: standalone)").matches ||
  (navigator as Navigator & { standalone?: boolean }).standalone === true;

/** Aceita o link de convite inteiro ou só a chave. */
function inviteKeyFrom(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  const m = /#convite=([^&\s]+)/.exec(text);
  if (m?.[1]) return decodeURIComponent(m[1]);
  return text.includes("://") ? null : text;
}

async function acceptInvite(key: string) {
  try {
    const { ok } = await api.checkClub(key);
    if (ok) {
      store.clubKey = key;
      notice = "Bem-vindo aos Guardiões da Estrada!";
      return true;
    }
    notice = "Este link de convite não é válido. Pede um novo a um membro.";
  } catch {
    notice = "Não foi possível confirmar o convite. Verifica a rede e tenta outra vez.";
  }
  return false;
}

mic.onBroken = () => render();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !session) return;
  audio.resumeAll();
});
mic.mode = store.mode;
mic.sensitivity = store.sensitivity;
sounds.spoken = store.spoken;

// ---------- arranque ----------

async function boot() {
  void spotify.init();
  await updater.register();
  updater.onChange = () => render();
  updater.startChecking();

  await handleLink();
  window.addEventListener("hashchange", () => void handleLink());
}

/** Links de convite (#convite=…) e de passeio (#codigo=…). */
async function handleLink() {
  const hash = new URLSearchParams(location.hash.slice(1));
  if (location.hash) history.replaceState(null, "", location.pathname);
  const invite = hash.get("convite");
  const code = normalizeCode(hash.get("codigo") ?? "");

  if (invite) await acceptInvite(invite);

  if (session) {
    render();
    return;
  }
  if (isGuestCode(code)) screen = { name: "code", code };
  else screen = store.clubKey ? { name: "home" } : { name: "welcome" };
  render();
}

// ---------- ações ----------

async function enterChannel(room: string) {
  const name = cleanName(store.name);
  if (!name) {
    notice = "Escreve primeiro a tua alcunha.";
    render();
    return;
  }
  // Ainda dentro do toque: prepara o leitor do Spotify, se a conta já estiver ligada.
  if (spotify.connected) void spotify.start();
  // Tudo isto tem de acontecer dentro do toque, por causa do iPhone.
  sounds.unlock();
  audio.unlock();
  busy = true;
  render();
  try {
    await mic.start(sounds.ctx);
  } catch {
    busy = false;
    notice = "Sem acesso ao microfone. Autoriza o microfone nas definições do telemóvel e tenta outra vez.";
    render();
    return;
  }
  await awake.on();
  session = new ChannelSession({
    room,
    name,
    clientId: store.clientId,
    clubKey: store.clubKey,
    mic,
    sounds,
    audio,
  });
  session.onChange = () => {
    applyVoicePrefs();
    const meNow = session?.me;
    spotify.setSpeaking(!!session?.members.some((m) => m.pid !== meNow && m.online && m.speaking));
    updateAudioSession();
    render();
  };
  session.onPositions = () => {
    if (rideView === "mapa") groupMap.update(session?.members ?? [], session?.positions ?? new Map(), session?.me ?? null);
    else render();
  };
  session.onAlert = (kind, from, mine) => showToast(mine ? `Enviaste: ${ALERTS[kind].label}` : ALERTS[kind].say(from));
  if (store.shareLocation) {
    locator.onFix = (fix) => session?.sendPosition(fix);
    locator.start();
  }
  session.onFatal = (err) => {
    leaveChannel(false);
    notice = err.message;
    if (err.code === "update_required") void updater.check();
    render();
  };
  setupHeadsetButton();
  screen = { name: "channel" };
  busy = false;
  render();
  await session.start();
}

function leaveChannel(notify = true) {
  session?.stop(notify);
  session = null;
  roleMenuFor = null;
  locator.stop();
  spotify.stopPlayback();
  mic.stop();
  setAudioSession("auto");
  void awake.off();
  screen = store.clubKey ? { name: "home" } : { name: "welcome" };
  render();
}

async function createGuestRide() {
  if (!store.clubKey) return;
  busy = true;
  render();
  try {
    const { code, expiresAt } = await api.createGuest(store.clubKey);
    const qr = await QRCode.toString(guestLink(code), {
      type: "svg",
      margin: 1,
      color: { dark: "#2f2b2c", light: "#f1eee8" },
    });
    screen = { name: "guest", code, expiresAt, qr };
  } catch (err) {
    notice = err instanceof Error ? err.message : "Não foi possível criar o código.";
  }
  busy = false;
  render();
}

function guestLink(code: string) {
  return `${location.origin}/#codigo=${code}`;
}

async function share(code: string) {
  const text = `Passeio com os Guardiões da Estrada. Entra com o código ${code}: ${guestLink(code)}`;
  if (navigator.share) {
    await navigator.share({ title: "Guardiões da Estrada", text }).catch(() => {});
  } else {
    location.href = `https://wa.me/?text=${encodeURIComponent(text)}`;
  }
}

/** Partilha o link de membro (leva a chave do clube: só para membros). */
async function inviteMember(key: string) {
  const link = `${location.origin}/#convite=${encodeURIComponent(key)}`;
  const text = `Convite para a app dos Guardiões da Estrada. Abre este link no telemóvel e escreve a tua alcunha. No iPhone, depois adiciona ao ecrã principal. Não partilhes fora do clube: ${link}`;
  if (navigator.share) {
    await navigator.share({ title: "Guardiões da Estrada", text }).catch(() => {});
    return;
  }
  try {
    await navigator.clipboard.writeText(link);
    notice = "Link de convite copiado. Cola-o no WhatsApp do clube.";
  } catch {
    location.href = `https://wa.me/?text=${encodeURIComponent(text)}`;
    return;
  }
  render();
}

function showToast(text: string) {
  toast = { text, until: Date.now() + 6000 };
  navigator.vibrate?.([200, 100, 200]);
  if (toastTimer !== null) clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast = null;
    render();
  }, 6000);
  render();
}

function applyVoicePrefs() {
  for (const m of session?.members ?? []) {
    const pref = voicePrefs.get(m.name);
    if (pref) audio.setPref(m.pid, pref);
  }
}

function isPtt() {
  return mic.mode === "ptt" || mic.mode === "music";
}

let releaseTimer: number | null = null;

/** Carregar para falar. No modo música o microfone só existe enquanto se fala. */
async function togglePtt() {
  if (releaseTimer !== null) clearTimeout(releaseTimer);
  releaseTimer = null;
  if (mic.mode === "music" && !mic.pttDown) {
    setAudioSession("auto");
    if (!mic.stream) {
      try {
        await mic.reopen();
      } catch {
        showToast("Não consegui ligar o microfone.");
        return;
      }
    }
  }
  mic.pttDown = !mic.pttDown;
  sounds.beep();
  if (mic.mode === "music" && !mic.pttDown) {
    releaseTimer = window.setTimeout(() => {
      releaseTimer = null;
      if (mic.mode === "music" && !mic.pttDown) {
        session?.dropMic();
        updateAudioSession();
      }
    }, 400);
  }
  render();
}

function setAudioSession(type: string) {
  const s = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (s && s.type !== type) {
    try {
      s.type = type;
    } catch {
      // tipo não suportado
    }
  }
}

/**
 * Modo música (iPhone): sem microfone, a app toca em modo "ambiente" e o Spotify continua;
 * quando alguém fala passa a "transitório", que baixa a música das outras apps.
 */
function updateAudioSession() {
  if (!session || mic.mode !== "music") return setAudioSession("auto");
  if (mic.stream) return;
  const me = session.me;
  const someone = session.members.some((m) => m.pid !== me && m.online && m.speaking);
  setAudioSession(someone ? "transient" : "ambient");
}

function setupHeadsetButton() {
  // Botão do auricular (play/pausa) para "carregar para falar". Nem todos os telemóveis o passam à app.
  if (!("mediaSession" in navigator)) return;
  const toggle = () => {
    if (isPtt()) void togglePtt();
  };
  for (const action of ["play", "pause", "togglemicrophone"] as MediaSessionAction[]) {
    try {
      navigator.mediaSession.setActionHandler(action, toggle);
    } catch {
      // ação não suportada
    }
  }
}

// ---------- desenho ----------

function esc(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function render() {
  const banner =
    updater.available && screen.name !== "channel"
      ? `<div class="banner"><span>Há uma versão nova da app.</span><button data-action="update">Atualizar</button></div>`
      : "";
  const note = notice ? `<p class="notice" role="status">${esc(notice)}</p>` : "";
  app.innerHTML = banner + note + view();
  app.dataset.screen = screen.name;
  bindMeter();
  bindDiag();
  const slot = document.getElementById("map-slot");
  if (slot) {
    void groupMap.mount(slot).then(() =>
      groupMap.update(session?.members ?? [], session?.positions ?? new Map(), session?.me ?? null),
    );
  }
}

function emblem(small = false) {
  // Marca provisória só com o nome, até haver logótipo oficial.
  return `<div class="wordmark${small ? " small" : ""}" role="img" aria-label="Guardiões da Estrada, desde 2025">
    <span class="wm-rule" aria-hidden="true"></span>
    <span class="wm-name">Guardiões</span>
    <span class="wm-sub">da Estrada</span>
    <span class="wm-est">Est. 2025</span>
  </div>`;
}

function nameField() {
  return `<label class="field"><span>A tua alcunha</span>
    <input id="name" maxlength="20" autocomplete="nickname" value="${esc(store.name)}" placeholder="ex.: Hugo"></label>`;
}

function view(): string {
  switch (screen.name) {
    case "welcome":
      return `<main class="stack center">
        ${emblem()}
        <p class="muted">Esta app é do motoclube. És membro? Cola aqui o link de convite que recebeste:</p>
        <form class="stack" data-form="invite">
          <input id="invite" autocomplete="off" autocapitalize="off" placeholder="Cola o link de convite" aria-label="Link de convite">
          <button class="btn primary" type="submit">Entrar como membro</button>
        </form>
        <p class="muted">Vens como convidado num passeio? Escreve o código:</p>
        <form class="stack" data-form="code">
          <input id="code" class="code-input" maxlength="4" autocapitalize="characters" autocomplete="off" placeholder="ABCD" aria-label="Código do passeio">
          <button class="btn" type="submit">Continuar</button>
        </form>
      </main>`;

    case "home":
      return `<main class="stack center">
        ${emblem()}
        ${store.name ? `<p class="hello">Olá, <strong>${esc(store.name)}</strong></p>` : nameField()}
        <button class="btn primary big" data-action="club" ${busy ? "disabled" : ""}>Entrar no clube</button>
        <button class="btn big" data-action="guest" ${busy ? "disabled" : ""}>Passeio com convidados</button>
        <button class="btn ghost" data-action="to-code">Entrar com código</button>
        <button class="btn ghost" data-action="invite-member">Convidar membro do clube</button>
        ${
          isIOS && !standalone
            ? `<section class="install stack">
                <h2>Instalar no iPhone</h2>
                <ol>
                  <li>Toca em <strong>Copiar link de convite</strong>.</li>
                  <li>Toca em Partilhar e depois em <strong>Adicionar ao ecrã principal</strong>.</li>
                  <li>Abre a app Guardiões e cola o link.</li>
                </ol>
                <button class="btn" data-action="copy-invite">Copiar link de convite</button>
              </section>`
            : ""
        }
        <button class="link" data-action="settings">Definições</button>
      </main>`;

    case "guest":
      return `<main class="stack center">
        <p class="muted">Código para convidados</p>
        <p class="big-code">${screen.code}</p>
        <div class="qr">${screen.qr}</div>
        <p class="muted small">Vale até ${new Date(screen.expiresAt).toLocaleString("pt-PT", { weekday: "long", hour: "2-digit", minute: "2-digit" })}.</p>
        <button class="btn" data-action="share">Partilhar no WhatsApp</button>
        <button class="btn primary big" data-action="join-guest" ${busy ? "disabled" : ""}>Entrar neste passeio</button>
        <button class="link" data-action="home">Voltar</button>
      </main>`;

    case "code":
      return `<main class="stack center">
        ${emblem(true)}
        <h1>Passeio dos Guardiões</h1>
        <form class="stack" data-form="join-code">
          <label class="field"><span>Código do passeio</span>
            <input id="code" class="code-input" maxlength="4" autocapitalize="characters" autocomplete="off" value="${esc(screen.code)}" placeholder="ABCD"></label>
          ${nameField()}
          <button class="btn primary big" type="submit" ${busy ? "disabled" : ""}>Entrar no passeio</button>
        </form>
        ${store.clubKey ? `<button class="link" data-action="home">Voltar</button>` : ""}
      </main>`;

    case "channel":
      return channelView();

    case "settings":
      return settingsView();
  }
}

function statusText() {
  if (!session) return "";
  switch (session.status) {
    case "connecting":
      return "A ligar…";
    case "reconnecting":
      return "Sem rede. A tentar voltar…";
    case "connected":
      return "";
    case "closed":
      return "Fora do canal";
  }
}

function channelView() {
  const s = session;
  const members = s?.members ?? [];
  const online = members.filter((m) => m.online).length;
  const st = statusText();
  const isBatedor = s?.myRole === "batedor";
  const amGuest = !store.clubKey;
  const muted = mic.muted;
  const alerts = (Object.keys(ALERTS) as AlertKind[])
    .map((k) => `<button class="alert-btn" data-action="alert" data-kind="${k}">${ALERTS[k].label}</button>`)
    .join("");
  return `<main class="ride">
    <header class="ride-top">
      <span class="ride-title">${esc(roomTitle())} · ${online} ligado${online === 1 ? "" : "s"}</span>
      ${st ? `<span class="ride-status">${esc(st)}</span>` : ""}
      <div class="meter ride-meter" aria-hidden="true"><div id="meter-bar"></div></div>
      ${!awake.active ? `<span class="ride-warn">O ecrã pode apagar-se: mantém a app aberta.</span>` : ""}
    </header>
    ${toast ? `<div class="toast" role="alert">${esc(toast.text)}</div>` : ""}
    ${mic.broken ? `<button class="toast" data-action="mic-fix">O microfone parou (outra app usou o som). Toca aqui para o ligar.</button>` : ""}
    <nav class="tabs" aria-label="Vista">
      <button class="${rideView === "lista" ? "on" : ""}" data-action="view" data-view="lista">Lista</button>
      <button class="${rideView === "mapa" ? "on" : ""}" data-action="view" data-view="mapa">Mapa</button>
    </nav>
    ${
      rideView === "mapa"
        ? `<div class="map-wrap"><div id="map-slot"></div>
            <button class="map-center" data-action="recenter">Ver todos</button>
            ${!store.shareLocation ? `<p class="map-note">Não estás a partilhar a tua localização (Definições).</p>` : locator.error ? `<p class="map-note">${esc(locator.error)}</p>` : ""}
          </div>`
        : `<ul class="members">${members.map((m) => memberRow(m, amGuest)).join("")}</ul>`
    }
    ${spotifyBar()}
    <div class="alerts">${alerts}</div>
    <div class="ride-actions">
      ${
        isPtt()
          ? `<button class="round ${mic.pttDown ? "on" : ""}" data-action="ptt">${mic.pttDown ? "A falar" : "Carregar para falar"}</button>`
          : `<button class="round ${muted ? "muted" : ""}" data-action="mute">${muted ? "Silenciado" : "Silenciar"}</button>`
      }
      ${isBatedor ? `<button class="btn pill" data-action="attention">Atenção (batedor)</button>` : ""}
      <div class="ride-links">
        <button class="link" data-action="leave">Sair do canal</button>
        <button class="link small" data-action="diag">${showDiag ? "Esconder diagnóstico" : "Diagnóstico"}</button>
      </div>
    </div>
    ${showDiag ? `<pre class="diag" id="diag">A medir…</pre>` : ""}
  </main>`;
}

function spotifyBar() {
  const s = spotify;
  if (s.status === "unconfigured") return "";
  let inner: string;
  if (s.status === "off") inner = `<button class="music-add" data-action="sp-login">Ligar o Spotify</button>`;
  else if (s.status === "waiting")
    inner = `<span class="music-title">À espera do Spotify… autoriza na janela que abriu.</span>
      <button class="link small" data-action="sp-cancel">Cancelar</button>`;
  else if (s.status === "error")
    inner = `<span class="music-title"><small>${esc(s.message ?? "Erro no Spotify")}</small></span>
      <button class="link small" data-action="sp-start">Tentar</button>`;
  else if (s.status === "starting") inner = `<button class="music-add" data-action="sp-start">Tocar o Spotify aqui</button>`;
  else if (!s.track) inner = `<button class="music-add" data-action="sp-here">Tocar o Spotify aqui</button>`;
  else {
    const state = s.ducked ? "<small>alguém fala</small>" : "";
    inner = `<button class="music-btn" data-action="sp-prev" aria-label="Música anterior">⏮\uFE0E</button>
      <button class="music-btn play" data-action="sp-toggle" aria-label="${s.paused ? "Tocar" : "Pausa"}">${s.paused && !s.ducked ? "▶\uFE0E" : "⏸\uFE0E"}</button>
      <button class="music-btn" data-action="sp-next" aria-label="Música seguinte">⏭\uFE0E</button>
      <span class="music-title">${esc(s.track)}${state}</span>`;
  }
  return `<div class="music-bar ${s.track && !s.paused ? "on" : ""}">${inner}</div>`;
}

function spotifySettings() {
  const s = spotify;
  if (s.status === "unconfigured") return "";
  return `<section class="stack update-box">
    <h2>Spotify</h2>
    <p class="muted small">A música do Spotify toca dentro da app e pára quando alguém do grupo fala. Precisa de Spotify Premium e de a tua conta estar autorizada pelo Hugo.</p>
    ${s.message ? `<p class="small">${esc(s.message)}</p>` : ""}
    ${
      s.connected
        ? `<button class="link danger" data-action="sp-logout">Desligar o Spotify</button>`
        : `<button class="btn" data-action="sp-login">Ligar o Spotify</button>`
    }
  </section>`;
}

function roomTitle() {
  const room = currentRoom;
  return room === CLUB_ROOM ? "CLUBE" : `PASSEIO ${room}`;
}

let currentRoom = CLUB_ROOM;

function roleLabel(role: Role) {
  return role === "batedor" ? "batedor" : role === "vassoura" ? "vassoura" : "";
}

function memberRow(m: Member, amGuest: boolean) {
  const me = m.pid === session?.me;
  const parts = [roleLabel(m.role), m.guest ? "convidado" : ""].filter(Boolean);
  const pref = voicePrefs.get(m.name) ?? { muted: false, volume: 1 };
  let state = "";
  if (!m.online) state = "sem rede";
  else if (m.muted) state = "silenciado";
  else if (m.speaking) state = "a falar";
  else if (pref.muted) state = "não o ouves";
  const mine = session?.me ? session.positions.get(session.me) : undefined;
  const theirs = session?.positions.get(m.pid);
  const dist = !me && mine && theirs ? formatDistance(distanceM(mine, theirs)) : "";
  const cls = ["member", m.speaking && m.online ? "speaking" : "", !m.online ? "offline" : "", m.role ?? ""].join(" ");
  const roles = amGuest
    ? ""
    : `<div class="menu-row">
        <button data-action="role" data-pid="${m.pid}" data-role="batedor">Batedor</button>
        <button data-action="role" data-pid="${m.pid}" data-role="vassoura">Vassoura</button>
        <button data-action="role" data-pid="${m.pid}" data-role="">Nenhum</button>
      </div>`;
  const voice = me
    ? ""
    : `<div class="menu-row">
        <button data-action="mute-person" data-name="${esc(m.name)}">${pref.muted ? "Voltar a ouvir" : "Não ouvir"}</button>
        ${
          isIOS
            ? ""
            : `<label class="vol">Volume <input type="range" min="0.1" max="1" step="0.1" value="${pref.volume}" data-volume="${esc(m.name)}"></label>`
        }
      </div>`;
  const menu = roleMenuFor === m.pid ? `<div class="role-menu">${roles}${voice}</div>` : "";
  return `<li class="${cls}">
    <button class="member-btn" data-action="role-menu" data-pid="${m.pid}">
      <span class="dot" aria-hidden="true"></span>
      <span class="who">${esc(m.name)}${me ? " (tu)" : ""}${parts.length ? ` · ${parts.join(" · ")}` : ""}</span>
      ${dist ? `<span class="dist">${dist}</span>` : ""}
      ${state ? `<span class="state">${state}</span>` : ""}
    </button>${menu}
  </li>`;
}

function settingsView() {
  const modes: [VoiceMode, string, string][] = [
    ["auto", "Voz automática", "O microfone abre sozinho quando falas."],
    ["open", "Sempre aberto", "Para quem tem pouco vento. Gasta um pouco mais de bateria."],
    ["ptt", "Carregar para falar", "Toca no botão grande, ou no botão do auricular se o telemóvel o deixar."],
    [
      "music",
      "Modo música (experimental)",
      "Para ouvires o Spotify no iPhone: o microfone só liga enquanto carregas para falar. Quando alguém fala, a música baixa.",
    ],
  ];
  const checked = updater.lastCheck
    ? `Última verificação às ${updater.lastCheck.toLocaleTimeString("pt-PT", { hour: "2-digit", minute: "2-digit" })}.`
    : "";
  return `<main class="stack settings">
    <h1>Definições</h1>
    ${nameField()}
    <fieldset class="stack">
      <legend>Modo de falar</legend>
      ${modes
        .map(
          ([value, label, hint]) => `<label class="radio"><input type="radio" name="mode" value="${value}" ${mic.mode === value ? "checked" : ""}>
            <span><strong>${label}</strong><small>${hint}</small></span></label>`,
        )
        .join("")}
    </fieldset>
    <label class="field"><span>Sensibilidade do microfone: <output id="sens-out">${mic.sensitivity}</output></span>
      <input id="sens" type="range" min="1" max="10" value="${mic.sensitivity}"></label>
    <div class="meter-wrap">
      <button class="btn" data-action="test-mic">${mic.stream ? "Parar teste" : "Testar microfone"}</button>
      <div class="meter" aria-hidden="true"><div id="meter-bar"></div></div>
    </div>
    <label class="radio"><input type="checkbox" id="share-location" ${store.shareLocation ? "checked" : ""}>
      <span><strong>Partilhar a minha localização</strong><small>Só com quem está no mesmo canal, e só enquanto lá estás.</small></span></label>
    <label class="radio"><input type="checkbox" id="spoken" ${sounds.spoken ? "checked" : ""}>
      <span><strong>Avisos falados</strong><small>"Entrou um motard no canal", "Pedem uma paragem".</small></span></label>
    ${spotifySettings()}
    <section class="stack update-box">
      <h2>Atualizações</h2>
      <p class="muted small">Versão ${esc(APP_VERSION)} · ${new Date(BUILT_AT).toLocaleDateString("pt-PT")}</p>
      ${updateMsg ? `<p class="small">${esc(updateMsg)}</p>` : ""}
      ${checked ? `<p class="muted small">${checked}</p>` : ""}
      <button class="btn ${updater.available ? "primary" : ""}" data-action="${updater.available ? "update" : "check-update"}">
        ${updater.available ? "Atualizar agora" : "Procurar atualizações"}</button>
    </section>
    ${store.clubKey ? `<button class="link danger" data-action="forget">Sair do clube neste telemóvel</button>` : ""}
    <button class="btn" data-action="back">Voltar</button>
  </main>`;
}

function bindDiag() {
  if (diagTimer !== null) clearInterval(diagTimer);
  diagTimer = null;
  if (!showDiag || screen.name !== "channel") return;
  let lastSent = 0;
  let lastRecv = 0;
  const tick = async () => {
    const el = document.getElementById("diag");
    if (!el || !session) return;
    const st = await session.stats();
    const sentRate = st ? Math.round(((st.sent - lastSent) * 8) / 1000) : 0;
    const recvRate = st ? Math.round(((st.received - lastRecv) * 8) / 1000) : 0;
    lastSent = st?.sent ?? 0;
    lastRecv = st?.received ?? 0;
    el.textContent = [
      `versão     ${APP_VERSION}`,
      `estado     ${session.status}`,
      `áudio      ${mic.audioState}${mic.fallbackOpen ? " (micro sempre aberto)" : ""}`,
      `micro      nível ${Math.round(mic.level * 100)}% · ${mic.gateOpen ? "a enviar" : "fechado"} · modo ${mic.mode}`,
      `enviar     ${st?.pub ?? "-"} · ${sentRate} kbit/s`,
      `receber    ${st?.sub ?? "-"} · ${recvRate} kbit/s · ${st?.tracks ?? 0} vozes · nível ${Math.round((st?.level ?? 0) * 100)}%`,
      `altifalante ${audio.playing}/${audio.count} a tocar${audio.lastError ? ` · erro ${audio.lastError}` : ""}`,
      `ecrã       ${awake.active ? "sempre ligado" : "pode apagar"}`,
      session.error ? `erro       ${session.error}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  };
  void tick();
  diagTimer = window.setInterval(() => void tick(), 1000);
}

function bindMeter() {
  if (meterTimer !== null) cancelAnimationFrame(meterTimer);
  const bar = document.getElementById("meter-bar");
  if (!bar || !mic.stream) return;
  const loop = () => {
    bar.style.transform = `scaleX(${mic.level.toFixed(3)})`;
    bar.classList.toggle("on", !!mic.track?.enabled);
    meterTimer = requestAnimationFrame(loop);
  };
  loop();
}

// ---------- eventos ----------

// iPhone: impede o zoom com dois dedos (o duplo toque já está desligado no CSS).
document.addEventListener("gesturestart", (ev) => ev.preventDefault());

app.addEventListener("input", (ev) => {
  const t = ev.target as HTMLInputElement;
  if (t.id === "name") store.name = t.value.trim();
  if (t.id === "code") t.value = normalizeCode(t.value).slice(0, 4);
  if (t.dataset.volume) {
    const name = t.dataset.volume;
    const pref = voicePrefs.get(name) ?? { muted: false, volume: 1 };
    voicePrefs.set(name, { ...pref, volume: Number(t.value) });
    applyVoicePrefs();
  }
  if (t.id === "sens") {
    mic.sensitivity = Number(t.value);
    store.sensitivity = mic.sensitivity;
    const out = document.getElementById("sens-out");
    if (out) out.textContent = t.value;
  }
});

app.addEventListener("change", (ev) => {
  const t = ev.target as HTMLInputElement;
  if (t.name === "mode") {
    mic.mode = t.value as VoiceMode;
    store.mode = mic.mode;
    mic.pttDown = false;
    if (session && mic.mode === "music") session.dropMic();
    else if (session && !mic.stream) void mic.reopen().catch(() => {});
    updateAudioSession();
  }
  if (t.id === "share-location") {
    store.shareLocation = t.checked;
    if (!t.checked) locator.stop();
  }
  if (t.id === "spoken") {
    sounds.spoken = t.checked;
    store.spoken = t.checked;
  }
});

app.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const form = ev.target as HTMLFormElement;
  if (form.dataset.form === "invite") {
    const key = inviteKeyFrom((form.querySelector("#invite") as HTMLInputElement).value);
    notice = null;
    if (!key) {
      notice = "Isso não parece um link de convite. Copia o link inteiro que recebeste.";
      render();
      return;
    }
    void acceptInvite(key).then((ok) => {
      if (ok) screen = { name: "home" };
      render();
    });
    return;
  }
  const code = normalizeCode((form.querySelector("#code") as HTMLInputElement | null)?.value ?? "");
  notice = null;
  if (!isGuestCode(code)) {
    notice = "O código tem 4 letras ou números, ex.: GDE7.";
    render();
    return;
  }
  if (form.dataset.form === "code") {
    screen = { name: "code", code };
    render();
  } else if (form.dataset.form === "join-code") {
    currentRoom = code;
    void enterChannel(code);
  }
});

app.addEventListener("click", (ev) => {
  // Qualquer toque ajuda o iPhone a manter o som a tocar.
  if (session) {
    sounds.unlock();
    audio.resumeAll();
    if (mic.broken) void mic.recover().then(() => render());
  }
  const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (!el) return;
  const action = el.dataset.action;
  notice = null;
  switch (action) {
    case "club":
      currentRoom = CLUB_ROOM;
      void enterChannel(CLUB_ROOM);
      return;
    case "guest":
      void createGuestRide();
      return;
    case "join-guest":
      if (screen.name === "guest") {
        currentRoom = screen.code;
        void enterChannel(screen.code);
      }
      return;
    case "share":
      if (screen.name === "guest") void share(screen.code);
      return;
    case "to-code":
      screen = { name: "code", code: "" };
      break;
    case "home":
      screen = store.clubKey ? { name: "home" } : { name: "welcome" };
      break;
    case "settings":
      screen = { name: "settings", back: screen };
      break;
    case "back":
      if (screen.name === "settings") {
        if (mic.stream && !session) mic.stop();
        screen = screen.back;
      }
      break;
    case "leave":
      leaveChannel(true);
      return;
    case "mute":
      session?.setMuted(!mic.muted);
      break;
    case "ptt":
      void togglePtt();
      return;
    case "mic-fix":
      return;
    case "sp-login":
      spotify.login();
      return;
    case "sp-cancel":
      spotify.cancelLogin();
      return;
    case "sp-logout":
      spotify.logout();
      return;
    case "sp-start":
      void spotify.start();
      return;
    case "sp-here":
      void spotify.playHere();
      return;
    case "sp-toggle":
      void spotify.toggle();
      return;
    case "sp-next":
      void spotify.next();
      return;
    case "sp-prev":
      void spotify.prev();
      return;
    case "attention":
      session?.attention();
      sounds.attention();
      return;
    case "role-menu":
      roleMenuFor = roleMenuFor === el.dataset.pid ? null : (el.dataset.pid ?? null);
      break;
    case "role":
      session?.setRole(el.dataset.pid ?? "", (el.dataset.role || null) as Role);
      roleMenuFor = null;
      break;
    case "test-mic":
      if (mic.stream) {
        mic.stop();
      } else {
        sounds.unlock();
        mic
          .start(sounds.ctx)
          .then(() => {
            sounds.beep();
            render();
          })
          .catch(() => {
            notice = "Sem acesso ao microfone.";
            render();
          });
      }
      break;
    case "view":
      rideView = el.dataset.view === "mapa" ? "mapa" : "lista";
      roleMenuFor = null;
      break;
    case "recenter":
      groupMap.recenter();
      return;
    case "alert": {
      const kind = el.dataset.kind;
      if (isAlertKind(kind)) session?.alert(kind);
      return;
    }
    case "mute-person": {
      const name = el.dataset.name ?? "";
      const pref = voicePrefs.get(name) ?? { muted: false, volume: 1 };
      voicePrefs.set(name, { ...pref, muted: !pref.muted });
      applyVoicePrefs();
      break;
    }
    case "diag":
      showDiag = !showDiag;
      break;
    case "invite-member":
      if (store.clubKey) void inviteMember(store.clubKey);
      return;
    case "copy-invite":
      if (store.clubKey) {
        const link = `${location.origin}/#convite=${encodeURIComponent(store.clubKey)}`;
        void navigator.clipboard.writeText(link).then(
          () => {
            notice = "Link copiado. Agora adiciona ao ecrã principal e cola-o na app.";
            render();
          },
          () => {
            notice = "Não foi possível copiar. Usa o link de convite que recebeste.";
            render();
          },
        );
      }
      return;
    case "check-update":
      updateMsg = "A procurar…";
      render();
      void updater.check().then((found) => {
        updateMsg = found ? "Há uma versão nova." : "Já tens a versão mais recente.";
        render();
      });
      return;
    case "update":
      if (session) return; // nunca a meio de uma viagem
      updateMsg = "A atualizar…";
      render();
      void updater.apply();
      return;
    case "forget":
      if (confirm("Sair do clube neste telemóvel? Vais precisar de um novo link de convite para voltar.")) {
        store.clubKey = null;
        screen = { name: "welcome" };
      }
      break;
  }
  render();
});

window.addEventListener("pagehide", () => {
  if (session) session.stop(true);
});

void boot().catch((err) => {
  console.error(err);
  notice = err instanceof ApiError ? err.message : "Algo correu mal ao abrir a app.";
  render();
});
