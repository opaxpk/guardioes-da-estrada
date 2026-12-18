import { DurableObject } from "cloudflare:workers";

/**
 * Ponte do início de sessão no Spotify.
 *
 * No iPhone, a app instalada no ecrã principal abre o Spotify numa janela à parte que não
 * partilha a memória da app. Por isso o Spotify devolve o código a este servidor
 * (/api/spotify/callback) e a app vai buscá-lo aqui (/api/spotify/claim), pelo `state`.
 * O código sozinho não serve para nada: só a app tem o `code_verifier` (PKCE) para o trocar.
 */
export class SpotifyRelay extends DurableObject {
  /** Guarda o código durante 5 minutos. */
  async put(code: string): Promise<void> {
    await this.ctx.storage.put("code", { code, at: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + 5 * 60 * 1000);
  }

  /** Devolve o código uma só vez. */
  async take(): Promise<string | null> {
    const v = await this.ctx.storage.get<{ code: string; at: number }>("code");
    if (!v) return null;
    await this.ctx.storage.deleteAll();
    return Date.now() - v.at < 5 * 60 * 1000 ? v.code : null;
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}

export function isState(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9_-]{32,64}$/.test(s);
}

export function callbackPage(ok: boolean): Response {
  const title = ok ? "Spotify ligado" : "Não foi possível ligar o Spotify";
  const text = ok
    ? "Já podes fechar esta janela e voltar à app Guardiões da Estrada."
    : "Fecha esta janela, volta à app e tenta outra vez.";
  const html = `<!doctype html><html lang="pt-PT"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#2f2b2c;color:#f1eee8;font:18px system-ui,sans-serif;text-align:center;padding:24px}
h1{font-size:1.4rem;text-transform:uppercase;letter-spacing:.04em}p{color:#b9b1aa}</style></head>
<body><main><h1>${title}</h1><p>${text}</p><p><a href="/" style="color:#f1eee8">Voltar à app</a></p></main></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
