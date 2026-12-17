// Servidor de voz falso (imita a API HTTPS do Realtime SFU) para testar o servidor sem a Cloudflare.
import { createServer } from "node:http";

export function startMockSfu(port) {
  const sessions = new Map(); // sessionId -> { tracks: Map(trackName -> mid), nextMid }
  const calls = [];
  let n = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : {};
    calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, json });
    const send = (obj, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const m = req.url.match(/^\/v1\/apps\/[^/]+\/sessions\/(new|([^/]+)\/(tracks\/new|renegotiate|tracks\/close))$/);
    if (!m) return send({ errorCode: "not_found" }, 404);
    if (m[1] === "new") {
      const id = `s${++n}`;
      sessions.set(id, { tracks: new Map(), nextMid: 0 });
      return send({ sessionId: id });
    }
    const s = sessions.get(m[2]);
    if (!s) return send({ errorCode: "session_not_found" }, 404);
    if (m[3] === "tracks/new") {
      const local = json.tracks.filter((t) => t.location === "local");
      const remote = json.tracks.filter((t) => t.location === "remote");
      if (local.length) {
        for (const t of local) s.tracks.set(t.trackName, t.mid);
        return send({ sessionDescription: { type: "answer", sdp: "v=0 answer" }, tracks: local.map((t) => ({ mid: t.mid, trackName: t.trackName })) });
      }
      const tracks = remote.map((t) => {
        const src = sessions.get(t.sessionId);
        if (!src?.tracks.has(t.trackName)) return { trackName: t.trackName, errorCode: "not_found" };
        return { trackName: t.trackName, sessionId: t.sessionId, mid: String(s.nextMid++) };
      });
      return send({ requiresImmediateRenegotiation: true, sessionDescription: { type: "offer", sdp: "v=0 offer" }, tracks });
    }
    if (m[3] === "renegotiate") return send({});
    if (m[3] === "tracks/close") return send({ requiresImmediateRenegotiation: true, sessionDescription: { type: "offer", sdp: "v=0 offer2" }, tracks: json.tracks });
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve({ server, calls, sessions })));
}
