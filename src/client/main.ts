import "./styles.css";
import QRCode from "qrcode";
import { api, ApiError } from "./api";
import { ChannelSession } from "./session";
import { Sounds } from "./sounds";
import { store } from "./store";
import { Updater } from "./update";
import { AudioPool, Mic, type VoiceMode } from "./voice";
import { ScreenAwake } from "./wake";
import { CLUB_ROOM, cleanName, isGuestCode, normalizeCode, type Member, type Role } from "../shared/protocol";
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

let screen: Screen = { name: "welcome" };
let session: ChannelSession | null = null;
let notice: string | null = null;
let busy = false;
let roleMenuFor: string | null = null;
let updateMsg: string | null = null;
let meterTimer: number | null = null;

mic.mode = store.mode;
mic.sensitivity = store.sensitivity;
sounds.spoken = store.spoken;

// ---------- arranque ----------

async function boot() {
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

  if (invite) {
    try {
      const { ok } = await api.checkClub(invite);
      if (ok) {
        store.clubKey = invite;
        notice = "Bem-vindo aos Guardiões da Estrada!";
      } else {
        notice = "Este link de convite não é válido. Pede um novo a um membro.";
      }
    } catch {
      notice = "Não foi possível confirmar o convite. Verifica a rede e abre o link outra vez.";
    }
  }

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
  session.onChange = () => render();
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
  mic.stop();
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

function setupHeadsetButton() {
  // Botão do auricular (play/pausa) para "carregar para falar". Nem todos os telemóveis o passam à app.
  if (!("mediaSession" in navigator)) return;
  const toggle = () => {
    if (mic.mode !== "ptt") return;
    mic.pttDown = !mic.pttDown;
    sounds.beep();
    render();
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
}

function emblem(small = false) {
  return `<img class="emblem${small ? " small" : ""}" src="/emblema.webp" alt="Guardiões da Estrada, EST. 2025" width="640" height="664">`;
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
        <h1>Guardiões da Estrada</h1>
        <p class="muted">Esta app é do motoclube. Para entrar como membro, abre o link de convite que um membro te enviou.</p>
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
  const title = s && (screen.name === "channel") ? roomTitle() : "";
  const st = statusText();
  const isBatedor = s?.myRole === "batedor";
  const amGuest = !store.clubKey;
  const muted = mic.muted;
  return `<main class="ride">
    <header class="ride-top">
      <span class="ride-title">${esc(title)} · ${online} ligado${online === 1 ? "" : "s"}</span>
      ${st ? `<span class="ride-status">${esc(st)}</span>` : ""}
      ${!awake.active ? `<span class="ride-warn">O ecrã pode apagar-se: mantém a app aberta.</span>` : ""}
    </header>
    <ul class="members">${members.map((m) => memberRow(m, amGuest)).join("")}</ul>
    <div class="ride-actions">
      ${
        mic.mode === "ptt"
          ? `<button class="round ${mic.pttDown ? "on" : ""}" data-action="ptt">${mic.pttDown ? "A falar" : "Carregar para falar"}</button>`
          : `<button class="round ${muted ? "muted" : ""}" data-action="mute">${muted ? "Silenciado" : "Silenciar"}</button>`
      }
      ${isBatedor ? `<button class="btn pill" data-action="attention">Atenção (batedor)</button>` : ""}
      <button class="link" data-action="leave">Sair do canal</button>
    </div>
  </main>`;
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
  let state = "";
  if (!m.online) state = "sem rede";
  else if (m.muted) state = "silenciado";
  else if (m.speaking) state = "a falar";
  const cls = ["member", m.speaking && m.online ? "speaking" : "", !m.online ? "offline" : "", m.role ?? ""].join(" ");
  const menu =
    roleMenuFor === m.pid
      ? `<div class="role-menu">
          <button data-action="role" data-pid="${m.pid}" data-role="batedor">Batedor</button>
          <button data-action="role" data-pid="${m.pid}" data-role="vassoura">Vassoura</button>
          <button data-action="role" data-pid="${m.pid}" data-role="">Nenhum</button>
        </div>`
      : "";
  return `<li class="${cls}">
    <button class="member-btn" ${amGuest ? "disabled" : `data-action="role-menu" data-pid="${m.pid}"`}>
      <span class="dot" aria-hidden="true"></span>
      <span class="who">${esc(m.name)}${me ? " (tu)" : ""}${parts.length ? ` · ${parts.join(" · ")}` : ""}</span>
      ${state ? `<span class="state">${state}</span>` : ""}
    </button>${menu}
  </li>`;
}

function settingsView() {
  const modes: [VoiceMode, string, string][] = [
    ["auto", "Voz automática", "O microfone abre sozinho quando falas."],
    ["open", "Sempre aberto", "Para quem tem pouco vento. Gasta um pouco mais de bateria."],
    ["ptt", "Carregar para falar", "Toca no botão grande, ou no botão do auricular se o telemóvel o deixar."],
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
    <label class="radio"><input type="checkbox" id="spoken" ${sounds.spoken ? "checked" : ""}>
      <span><strong>Avisos falados</strong><small>"Rui entrou", "Ana perdeu a rede".</small></span></label>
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

app.addEventListener("input", (ev) => {
  const t = ev.target as HTMLInputElement;
  if (t.id === "name") store.name = t.value.trim();
  if (t.id === "code") t.value = normalizeCode(t.value).slice(0, 4);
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
  }
  if (t.id === "spoken") {
    sounds.spoken = t.checked;
    store.spoken = t.checked;
  }
});

app.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const form = ev.target as HTMLFormElement;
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
      mic.pttDown = !mic.pttDown;
      sounds.beep();
      break;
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
