import type { Map as LMap, CircleMarker, LatLngExpression } from "leaflet";
import type { Member, Position } from "../shared/protocol";

type Leaflet = typeof import("leaflet");

/**
 * Mapa do grupo. O elemento é criado uma vez e reaproveitado entre desenhos
 * do ecrã, para o mapa não recomeçar sempre que alguém fala.
 */
export class GroupMap {
  readonly el: HTMLDivElement;
  private L: Leaflet | null = null;
  private map: LMap | null = null;
  private markers = new Map<string, CircleMarker>();
  private followed = true;
  private loading: Promise<void> | null = null;

  constructor() {
    this.el = document.createElement("div");
    this.el.className = "group-map";
  }

  private load() {
    this.loading ??= (async () => {
      const [L] = await Promise.all([import("leaflet"), import("leaflet/dist/leaflet.css")]);
      this.L = L;
      this.map = L.map(this.el, { zoomControl: false, attributionControl: true }).setView([39.5, -8], 7);
      L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
        maxZoom: 19,
        subdomains: "abcd",
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> © <a href="https://carto.com/attributions">CARTO</a>',
      }).addTo(this.map);
      this.map.on("dragstart", () => (this.followed = false));
    })();
    return this.loading;
  }

  /** Mete o mapa dentro de `slot` (chamar depois de cada desenho do ecrã). */
  async mount(slot: HTMLElement) {
    slot.append(this.el);
    await this.load();
    this.map?.invalidateSize();
  }

  recenter() {
    this.followed = true;
    this.fit();
  }

  update(members: Member[], positions: Map<string, Position>, me: string | null) {
    const L = this.L;
    const map = this.map;
    if (!L || !map) return;
    const present = new Set<string>();
    for (const m of members) {
      const p = positions.get(m.pid);
      if (!p) continue;
      present.add(m.pid);
      const color = m.speaking ? "#e5412d" : m.pid === me ? "#f1eee8" : m.role ? "#f2b33d" : "#5cc08a";
      let marker = this.markers.get(m.pid);
      const at: LatLngExpression = [p.lat, p.lng];
      if (!marker) {
        marker = L.circleMarker(at, { radius: 11, weight: 3, color: "#2f2b2c", fillOpacity: 1, fillColor: color });
        marker.bindTooltip("", { permanent: true, direction: "right", className: "map-label", offset: [10, 0] });
        marker.addTo(map);
        this.markers.set(m.pid, marker);
      }
      marker.setLatLng(at);
      marker.setStyle({ fillColor: color, radius: m.speaking ? 14 : 11 });
      const tag = m.role ? ` · ${m.role}` : "";
      const speed = p.kmh != null && p.kmh > 3 ? ` · ${p.kmh} km/h` : "";
      marker.setTooltipContent(`${escapeHtml(m.name)}${m.pid === me ? " (tu)" : ""}${tag}${speed}`);
    }
    for (const [pid, marker] of this.markers) {
      if (!present.has(pid)) {
        marker.remove();
        this.markers.delete(pid);
      }
    }
    if (this.followed) this.fit();
  }

  private fit() {
    const L = this.L;
    const map = this.map;
    if (!L || !map || this.markers.size === 0) return;
    const points = [...this.markers.values()].map((m) => m.getLatLng());
    if (points.length === 1) map.setView(points[0]!, Math.max(map.getZoom(), 14));
    else map.fitBounds(L.latLngBounds(points), { padding: [40, 40], maxZoom: 16 });
  }
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
