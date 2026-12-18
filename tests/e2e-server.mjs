// Teste de ponta a ponta do servidor: wrangler dev + servidor de voz falso.
// Uso: node tests/e2e-server.mjs   (precisa de `npm run build` antes)
import { spawn } from "node:child_process";
import { writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { startMockSfu } from "./mock-sfu.mjs";

const SFU_PORT = 9911;
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const CLUB_KEY = "chave-de-teste-123";
const version = /APP_VERSION = "([^"]+)"/.exec(readFileSync("src/shared/version.ts", "utf8"))[1];

const hadVars = existsSync(".dev.vars");
if (!hadVars) {
  writeFileSync(".dev.vars", `SFU_APP_ID=app-teste\nSFU_APP_TOKEN=token-teste\nSFU_API_BASE=http://127.0.0.1:${SFU_PORT}/v1\nCLUB_KEY=${CLUB_KEY}\n`);
}
rmSync(".wrangler/e2e-state", { recursive: true, force: true });
const sfu = await startMockSfu(SFU_PORT);
const wr = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", ".wrangler/e2e-state"], {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
});
let log = "";
wr.stdout.on("data", (d) => (log += d));
wr.stderr.on("data", (d) => (log += d));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUp() {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${BASE}/api/version`);
      if (r.ok) return;
    } catch {}
    await sleep(500);
  }
  throw new Error("wrangler dev não arrancou:\n" + log);
}
const post = async (path, body, headers = {}) => {
  const r = await fetch(BASE + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
function socket(room, creds) {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/rooms/${room}/ws?pid=${creds.pid}`, ["guardioes", `t.${creds.token}`]);
  const messages = [];
  ws.onmessage = (e) => messages.push(JSON.parse(e.data));
  const opened = new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  return { ws, messages, opened };
}
const lastMembers = (s) => [...s.messages].reverse().find((m) => m.t === "members")?.members;

let failed = false;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push(`ok   ${name}`);
  } catch (err) {
    failed = true;
    results.push(`FAIL ${name}\n     ${err.stack?.split("\n").slice(0, 3).join("\n     ")}`);
  }
}

try {
  await waitUp();

  await test("versão e app servidas", async () => {
    const v = await (await fetch(`${BASE}/api/version`)).json();
    assert.equal(v.version, version);
    const html = await (await fetch(`${BASE}/`)).text();
    assert.match(html, /Guardiões da Estrada/);
    const sw = await fetch(`${BASE}/sw.js`);
    assert.equal(sw.status, 200);
  });

  await test("chave do clube", async () => {
    assert.equal((await post("/api/club/check", { clubKey: CLUB_KEY })).body.ok, true);
    assert.equal((await post("/api/club/check", { clubKey: "errada" })).body.ok, false);
  });

  await test("canal do clube recusa quem não é membro", async () => {
    const r = await post("/api/rooms/clube/join", { name: "Intruso", clientId: "x1", clubKey: "errada", version });
    assert.equal(r.status, 403);
  });

  await test("versão antiga tem de atualizar", async () => {
    const r = await post("/api/rooms/clube/join", { name: "Hugo", clientId: "c1", clubKey: CLUB_KEY, version: "0.0.1" });
    assert.equal(r.status, 426);
    assert.equal(r.body.error, "update_required");
  });

  let hugo, rui, sHugo, sRui;
  await test("dois membros entram, publicam e ouvem-se", async () => {
    const a = await post("/api/rooms/clube/join", { name: "Hugo", clientId: "c1", clubKey: CLUB_KEY, version });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    hugo = { pid: a.body.pid, token: a.body.token };
    sHugo = socket("clube", hugo);
    await sHugo.opened;
    const pub = await post("/api/rooms/clube/publish", { offer: { type: "offer", sdp: "x" }, mid: "0" }, { "x-pid": hugo.pid, "x-token": hugo.token });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    assert.equal(pub.body.answer.type, "answer");

    const b = await post("/api/rooms/clube/join", { name: "Rui", clientId: "c2", clubKey: CLUB_KEY, version });
    rui = { pid: b.body.pid, token: b.body.token };
    sRui = socket("clube", rui);
    await sRui.opened;
    await post("/api/rooms/clube/publish", { offer: { type: "offer", sdp: "x" }, mid: "0" }, { "x-pid": rui.pid, "x-token": rui.token });
    await sleep(300);
    const members = lastMembers(sHugo);
    assert.deepEqual(members.map((m) => m.name), ["Hugo", "Rui"]);
    assert.ok(members.every((m) => m.publishing && m.online));

    const sub = await post("/api/rooms/clube/subscribe", { pids: [rui.pid] }, { "x-pid": hugo.pid, "x-token": hugo.token });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    assert.equal(sub.body.tracks.length, 1);
    assert.equal(sub.body.tracks[0].pid, rui.pid);
    assert.equal(sub.body.offer.type, "offer");
    const ren = await post("/api/rooms/clube/renegotiate", { answer: { type: "answer", sdp: "y" } }, { "x-pid": hugo.pid, "x-token": hugo.token });
    assert.equal(ren.status, 200);
    // O segredo do servidor de voz vai no cabeçalho, nunca para o browser.
    assert.ok(sfu.calls.every((c) => c.auth === "Bearer token-teste"));
  });

  await test("token errado é recusado", async () => {
    const r = await post("/api/rooms/clube/subscribe", { pids: [] }, { "x-pid": hugo.pid, "x-token": "errado" });
    assert.equal(r.status, 401);
  });

  await test("a falar, funções e sinal de atenção", async () => {
    sRui.ws.send(JSON.stringify({ t: "speaking", on: true }));
    sHugo.ws.send(JSON.stringify({ t: "role", pid: hugo.pid, role: "batedor" }));
    sHugo.ws.send(JSON.stringify({ t: "role", pid: rui.pid, role: "vassoura" }));
    await sleep(300);
    const m = lastMembers(sRui);
    assert.equal(m.find((x) => x.name === "Rui").speaking, true);
    assert.equal(m.find((x) => x.name === "Hugo").role, "batedor");
    assert.equal(m.find((x) => x.name === "Rui").role, "vassoura");
    // Só o batedor pode mandar o sinal.
    sRui.ws.send(JSON.stringify({ t: "attention" }));
    sHugo.ws.send(JSON.stringify({ t: "attention" }));
    await sleep(300);
    const att = sRui.messages.filter((x) => x.t === "attention");
    assert.equal(att.length, 1);
    assert.equal(att[0].from, "Hugo");
  });

  await test("posições e alertas do grupo", async () => {
    sHugo.ws.send(JSON.stringify({ t: "pos", lat: 38.7223, lng: -9.1393, acc: 8, kmh: 54.4 }));
    sRui.ws.send(JSON.stringify({ t: "pos", lat: 999, lng: 0, acc: 1, kmh: null })); // inválida
    sRui.ws.send(JSON.stringify({ t: "alert", kind: "combustivel" }));
    sRui.ws.send(JSON.stringify({ t: "alert", kind: "combustivel" })); // repetido em menos de 5 s
    sRui.ws.send(JSON.stringify({ t: "alert", kind: "inventado" }));
    await sleep(300);
    const pos = sRui.messages.filter((x) => x.t === "pos");
    assert.equal(pos.length, 1);
    assert.equal(pos[0].position.pid, hugo.pid);
    assert.equal(pos[0].position.kmh, 54);
    const alerts = sHugo.messages.filter((x) => x.t === "alert");
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].kind, "combustivel");
    assert.equal(alerts[0].from, "Rui");
    // Quem liga depois recebe as posições atuais.
    const late = socket("clube", rui);
    await late.opened;
    await sleep(300);
    const snap = late.messages.find((x) => x.t === "positions");
    assert.equal(snap.positions.length, 1);
    late.ws.close();
    await sleep(200);
  });

  await test("voltar a entrar do mesmo telemóvel substitui a entrada antiga", async () => {
    const again = await post("/api/rooms/clube/join", { name: "Rui", clientId: "c2", clubKey: CLUB_KEY, version });
    assert.equal(again.status, 200);
    await sleep(300);
    const m = lastMembers(sHugo);
    assert.deepEqual(m.map((x) => x.name), ["Hugo", "Rui"]);
    assert.equal(m.find((x) => x.name === "Rui").role, "vassoura", "mantém a função");
    rui = { pid: again.body.pid, token: again.body.token };
  });

  await test("passeio com convidados", async () => {
    const denied = await post("/api/guest", { clubKey: "errada" });
    assert.equal(denied.status, 403);
    const g = await post("/api/guest", { clubKey: CLUB_KEY });
    assert.equal(g.status, 200);
    assert.match(g.body.code, /^[A-HJ-NP-Z2-9]{4}$/);
    const info = await (await fetch(`${BASE}/api/guest/${g.body.code.toLowerCase()}`)).json();
    assert.equal(info.open, true);
    const guest = await post(`/api/rooms/${g.body.code}/join`, { name: "Tiago", clientId: "c9", version });
    assert.equal(guest.status, 200, JSON.stringify(guest.body));
    assert.equal(guest.body.members[0].guest, true);
    const wrong = await post("/api/rooms/ZZZZ/join", { name: "Tiago", clientId: "c9", version });
    assert.equal(wrong.status, 404);
    // Convidado não entra no canal do clube.
    const club = await post("/api/rooms/clube/join", { name: "Tiago", clientId: "c9", version });
    assert.equal(club.status, 403);
  });

  await test("canal cheio aos 10", async () => {
    for (let i = 0; i < 8; i++) {
      const r = await post("/api/rooms/clube/join", { name: `M${i}`, clientId: `cx${i}`, clubKey: CLUB_KEY, version });
      assert.equal(r.status, 200);
    }
    const full = await post("/api/rooms/clube/join", { name: "Extra", clientId: "cy", clubKey: CLUB_KEY, version });
    assert.equal(full.status, 409);
  });

  await test("ponte do Spotify entrega o código uma só vez", async () => {
    const cfg = await (await fetch(BASE + "/api/config")).json();
    assert.ok("spotifyClientId" in cfg);
    const state = "s".repeat(40);
    const page = await fetch(BASE + `/api/spotify/callback?state=${state}&code=abc123`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Spotify ligado/);
    const first = await post("/api/spotify/claim", { state });
    assert.equal(first.body.code, "abc123");
    const again = await post("/api/spotify/claim", { state });
    assert.equal(again.body.code, null);
    const bad = await fetch(BASE + "/api/spotify/callback?state=curto&code=x");
    assert.match(await bad.text(), /Não foi possível/);
  });

  await test("sair do canal", async () => {
    const r = await post("/api/rooms/clube/leave", {}, { "x-pid": rui.pid, "x-token": rui.token });
    assert.equal(r.status, 200);
    await sleep(300);
    assert.ok(!lastMembers(sHugo).some((x) => x.name === "Rui"));
  });

  sHugo?.ws.close();
  sRui?.ws.close();
} catch (err) {
  failed = true;
  results.push(`FAIL arranque: ${err.message}`);
} finally {
  console.log(results.join("\n"));
  wr.kill("SIGTERM");
  sfu.server.close();
  if (!hadVars) rmSync(".dev.vars", { force: true });
  rmSync(".wrangler/e2e-state", { recursive: true, force: true });
  if (failed) {
    console.log("\n--- registo do wrangler ---\n" + log.slice(0, 4000));
    process.exitCode = 1;
  }
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}
