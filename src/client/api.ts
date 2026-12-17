import type {
  ApiErrorBody,
  GuestRoomResponse,
  JoinResponse,
  PublishResponse,
  SessionDescription,
  SubscribeResponse,
} from "../shared/protocol";
import { APP_VERSION } from "../shared/version";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      ...init,
      cache: "no-store",
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
  } catch {
    throw new ApiError(0, "offline", "Sem rede. A tentar outra vez…");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // sem corpo
  }
  if (!res.ok) {
    const err = body as Partial<ApiErrorBody> | null;
    throw new ApiError(res.status, err?.error ?? "http", err?.message ?? `Erro ${res.status}.`);
  }
  return body as T;
}

export interface Creds {
  room: string;
  pid: string;
  token: string;
}

function authed(creds: Creds): Record<string, string> {
  return { "x-pid": creds.pid, "x-token": creds.token };
}

export const api = {
  version: () => request<{ version: string }>("/api/version"),

  checkClub: (clubKey: string) =>
    request<{ ok: boolean }>("/api/club/check", { method: "POST", body: JSON.stringify({ clubKey }) }),

  createGuest: (clubKey: string) =>
    request<GuestRoomResponse>("/api/guest", { method: "POST", body: JSON.stringify({ clubKey }) }),

  guestInfo: (code: string) =>
    request<{ open: boolean; expiresAt: number | null }>(`/api/guest/${encodeURIComponent(code)}`),

  join: (room: string, name: string, clientId: string, clubKey: string | null) =>
    request<JoinResponse>(`/api/rooms/${encodeURIComponent(room)}/join`, {
      method: "POST",
      body: JSON.stringify({ name, clientId, clubKey: clubKey ?? undefined, version: APP_VERSION }),
    }),

  publish: (creds: Creds, offer: SessionDescription, mid: string) =>
    request<PublishResponse>(`/api/rooms/${encodeURIComponent(creds.room)}/publish`, {
      method: "POST",
      headers: authed(creds),
      body: JSON.stringify({ offer, mid }),
    }),

  subscribe: (creds: Creds, pids: string[]) =>
    request<SubscribeResponse>(`/api/rooms/${encodeURIComponent(creds.room)}/subscribe`, {
      method: "POST",
      headers: authed(creds),
      body: JSON.stringify({ pids }),
    }),

  renegotiate: (creds: Creds, answer: SessionDescription) =>
    request<{ ok: true }>(`/api/rooms/${encodeURIComponent(creds.room)}/renegotiate`, {
      method: "POST",
      headers: authed(creds),
      body: JSON.stringify({ answer }),
    }),

  unsubscribe: (creds: Creds, mids: string[]) =>
    request<{ offer: SessionDescription | null }>(`/api/rooms/${encodeURIComponent(creds.room)}/unsubscribe`, {
      method: "POST",
      headers: authed(creds),
      body: JSON.stringify({ mids }),
    }),

  leave: (creds: Creds) =>
    request<{ ok: true }>(`/api/rooms/${encodeURIComponent(creds.room)}/leave`, {
      method: "POST",
      headers: authed(creds),
      body: "{}",
      keepalive: true,
    }),

  socketUrl: (creds: Creds) => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/api/rooms/${encodeURIComponent(creds.room)}/ws?pid=${encodeURIComponent(creds.pid)}`;
  },
};
