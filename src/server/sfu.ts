import type { SessionDescription } from "../shared/protocol";

/** Cliente mínimo da API HTTPS do Cloudflare Realtime SFU. */
export interface Sfu {
  newSession(): Promise<string>;
  pushTrack(
    sessionId: string,
    offer: SessionDescription,
    mid: string,
    trackName: string,
  ): Promise<SessionDescription>;
  pullTracks(
    sessionId: string,
    tracks: { sessionId: string; trackName: string }[],
  ): Promise<{
    tracks: { trackName: string; sessionId: string; mid: string }[];
    offer: SessionDescription | null;
  }>;
  renegotiate(sessionId: string, answer: SessionDescription): Promise<void>;
  closeTracks(sessionId: string, mids: string[]): Promise<SessionDescription | null>;
}

export class SfuError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

interface SfuTrackResult {
  mid?: string;
  trackName?: string;
  sessionId?: string;
  errorCode?: string;
  errorDescription?: string;
}

interface SfuResult {
  sessionId?: string;
  sessionDescription?: SessionDescription;
  requiresImmediateRenegotiation?: boolean;
  tracks?: SfuTrackResult[];
  errorCode?: string;
  errorDescription?: string;
}

export class RealtimeSfu implements Sfu {
  private readonly base: string;

  constructor(
    appId: string,
    private readonly token: string,
    apiBase = "https://rtc.live.cloudflare.com/v1",
  ) {
    this.base = `${apiBase}/apps/${encodeURIComponent(appId)}`;
  }

  async newSession(): Promise<string> {
    const res = await this.call("/sessions/new", "POST");
    if (!res.sessionId) throw new SfuError("O servidor de voz não criou a sessão.");
    return res.sessionId;
  }

  async pushTrack(
    sessionId: string,
    offer: SessionDescription,
    mid: string,
    trackName: string,
  ): Promise<SessionDescription> {
    const res = await this.call(`/sessions/${enc(sessionId)}/tracks/new`, "POST", {
      sessionDescription: offer,
      tracks: [{ location: "local", mid, trackName }],
    });
    checkTracks(res);
    if (res.sessionDescription?.type !== "answer") {
      throw new SfuError("O servidor de voz não respondeu à oferta.");
    }
    return res.sessionDescription;
  }

  async pullTracks(
    sessionId: string,
    tracks: { sessionId: string; trackName: string }[],
  ) {
    const res = await this.call(`/sessions/${enc(sessionId)}/tracks/new`, "POST", {
      tracks: tracks.map((t) => ({ location: "remote", ...t })),
    });
    const out: { trackName: string; sessionId: string; mid: string }[] = [];
    for (const t of res.tracks ?? []) {
      // Uma faixa que já não existe (o membro saiu) não estraga as outras.
      if (t.errorCode || !t.mid || !t.trackName) continue;
      const wanted = tracks.find((w) => w.trackName === t.trackName);
      out.push({
        trackName: t.trackName,
        sessionId: t.sessionId ?? wanted?.sessionId ?? "",
        mid: t.mid,
      });
    }
    const offer =
      res.requiresImmediateRenegotiation && res.sessionDescription?.type === "offer"
        ? res.sessionDescription
        : null;
    return { tracks: out, offer };
  }

  async renegotiate(sessionId: string, answer: SessionDescription): Promise<void> {
    await this.call(`/sessions/${enc(sessionId)}/renegotiate`, "PUT", {
      sessionDescription: answer,
    });
  }

  async closeTracks(sessionId: string, mids: string[]) {
    if (mids.length === 0) return null;
    const res = await this.call(`/sessions/${enc(sessionId)}/tracks/close`, "PUT", {
      force: true,
      tracks: mids.map((mid) => ({ mid })),
    });
    return res.requiresImmediateRenegotiation && res.sessionDescription?.type === "offer"
      ? res.sessionDescription
      : null;
  }

  private async call(
    path: string,
    method: "POST" | "PUT",
    body?: unknown,
  ): Promise<SfuResult> {
    let response: Response;
    try {
      response = await fetch(`${this.base}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new SfuError("Não foi possível falar com o servidor de voz.", 503);
    }
    let json: SfuResult = {};
    try {
      json = (await response.json()) as SfuResult;
    } catch {
      // corpo vazio ou inválido
    }
    if (!response.ok) {
      throw new SfuError(
        `Servidor de voz respondeu ${response.status}.`,
        response.status >= 500 || response.status === 429 ? 503 : 502,
      );
    }
    if (json.errorCode) {
      throw new SfuError(`Servidor de voz: ${json.errorCode}.`);
    }
    return json;
  }
}

function checkTracks(res: SfuResult) {
  const bad = res.tracks?.find((t) => t.errorCode);
  if (bad) throw new SfuError(`Servidor de voz recusou a faixa: ${bad.errorCode}.`);
}

function enc(v: string) {
  return encodeURIComponent(v);
}
