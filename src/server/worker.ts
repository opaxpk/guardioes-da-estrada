import {
  CLUB_ROOM,
  CODE_ALPHABET,
  CODE_LENGTH,
  isGuestCode,
  normalizeCode,
  type GuestRoomResponse,
} from "../shared/protocol";
import { APP_VERSION } from "../shared/version";
import { HttpError, json, readJson, sameSecret } from "./http";
import { Room, type Env } from "./room";
import { SpotifyRelay, callbackPage, isState } from "./spotify";

export { Room, SpotifyRelay };

/** Um código de convidados vale até 24 horas. */
const GUEST_TTL_MS = 24 * 60 * 60 * 1000;

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/api/")) return await api(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.code, message: err.message }, err.status);
      console.error(err);
      return json({ error: "internal", message: "Erro inesperado no servidor." }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function isMember(env: Env, key: unknown): Promise<boolean> {
  if (!env.CLUB_KEY) throw new HttpError(500, "club_not_configured", "A chave do clube ainda não está configurada.");
  return typeof key === "string" && (await sameSecret(key, env.CLUB_KEY));
}

async function api(request: Request, env: Env, url: URL): Promise<Response> {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", ...]

  if (parts[1] === "version" && request.method === "GET") {
    return json({ version: APP_VERSION });
  }

  if (parts[1] === "config" && request.method === "GET") {
    return json({ spotifyClientId: env.SPOTIFY_CLIENT_ID || null });
  }

  // O Spotify volta aqui depois de a pessoa autorizar.
  if (parts[1] === "spotify" && parts[2] === "callback" && request.method === "GET") {
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (!isState(state) || !code || code.length > 2048) return callbackPage(false);
    await env.SPOTIFY.get(env.SPOTIFY.idFromName(state)).put(code);
    return callbackPage(true);
  }

  // A app vai buscar o código (uma só vez).
  if (parts[1] === "spotify" && parts[2] === "claim" && request.method === "POST") {
    const body = await readJson<{ state?: unknown }>(request);
    if (!isState(body.state)) throw new HttpError(400, "bad_state", "Pedido inválido.");
    const code = await env.SPOTIFY.get(env.SPOTIFY.idFromName(body.state)).take();
    return json({ code });
  }

  if (parts[1] === "club" && parts[2] === "check" && request.method === "POST") {
    const body = await readJson<{ clubKey?: unknown }>(request);
    return json({ ok: await isMember(env, body.clubKey) });
  }

  // Criar um passeio com convidados (só membros).
  if (parts[1] === "guest" && parts.length === 2 && request.method === "POST") {
    const body = await readJson<{ clubKey?: unknown }>(request);
    if (!(await isMember(env, body.clubKey))) {
      throw new HttpError(403, "not_member", "Só membros podem criar passeios com convidados.");
    }
    const expiresAt = Date.now() + GUEST_TTL_MS;
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = randomCode();
      const stub = env.ROOMS.get(env.ROOMS.idFromName(`g-${code}`));
      if (await stub.openGuest(expiresAt)) {
        return json({ code, expiresAt } satisfies GuestRoomResponse);
      }
    }
    throw new HttpError(503, "busy", "Não foi possível criar o código. Tenta outra vez.");
  }

  // Ver se um código de convidados é válido.
  if (parts[1] === "guest" && parts[2] && request.method === "GET") {
    const code = normalizeCode(parts[2]);
    if (!isGuestCode(code)) return json({ open: false, expiresAt: null });
    const stub = env.ROOMS.get(env.ROOMS.idFromName(`g-${code}`));
    return json(await stub.guestInfo());
  }

  // /api/rooms/:room/:action  (room = "clube" ou um código de convidados)
  if (parts[1] === "rooms" && parts[2] && parts[3] && parts.length === 4) {
    const roomParam = parts[2];
    let roomId: string;
    let kind: "club" | "guest";
    if (roomParam === CLUB_ROOM) {
      roomId = CLUB_ROOM;
      kind = "club";
    } else {
      const code = normalizeCode(roomParam);
      if (!isGuestCode(code)) throw new HttpError(404, "code_expired", "Este código não existe ou já expirou.");
      roomId = `g-${code}`;
      kind = "guest";
    }
    const headers = new Headers(request.headers);
    headers.set("x-room-kind", kind);
    headers.delete("x-member");
    let body: string | undefined;
    if (parts[3] === "join") {
      body = await request.text();
      let clubKey: unknown;
      try {
        clubKey = (JSON.parse(body || "{}") as { clubKey?: unknown }).clubKey;
      } catch {
        throw new HttpError(400, "bad_json", "Pedido inválido.");
      }
      if (clubKey !== undefined && (await isMember(env, clubKey))) headers.set("x-member", "1");
    }
    const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
    const forwarded = new Request(url.toString(), {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : (body ?? request.body),
    });
    return stub.fetch(forwarded);
  }

  throw new HttpError(404, "not_found", "Pedido desconhecido.");
}

function randomCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}
