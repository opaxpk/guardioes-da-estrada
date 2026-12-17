/** Partilha a posição da mota com o grupo, só enquanto se está no canal. */
export interface Fix {
  lat: number;
  lng: number;
  acc: number;
  kmh: number | null;
}

export class Locator {
  last: Fix | null = null;
  error: string | null = null;
  onFix: (fix: Fix) => void = () => {};
  private watch: number | null = null;
  private sentAt = 0;
  private sent: Fix | null = null;

  get supported() {
    return "geolocation" in navigator;
  }

  start() {
    if (!this.supported || this.watch !== null) return;
    this.watch = navigator.geolocation.watchPosition(
      (p) => {
        this.error = null;
        const fix: Fix = {
          lat: p.coords.latitude,
          lng: p.coords.longitude,
          acc: p.coords.accuracy,
          kmh: p.coords.speed == null ? null : p.coords.speed * 3.6,
        };
        this.last = fix;
        // Envia quando se mexeu 15 m ou passaram 10 s.
        const now = Date.now();
        if (!this.sent || distanceM(this.sent, fix) > 15 || now - this.sentAt > 10_000) {
          this.sent = fix;
          this.sentAt = now;
          this.onFix(fix);
        }
      },
      (err) => {
        this.error = err.code === err.PERMISSION_DENIED ? "Localização recusada" : "Sem GPS";
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 20_000 },
    );
  }

  stop() {
    if (this.watch !== null) navigator.geolocation.clearWatch(this.watch);
    this.watch = null;
    this.sent = null;
  }
}

/** Distância em metros entre dois pontos (fórmula de haversine). */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function formatDistance(m: number): string {
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  return `${(m / 1000).toLocaleString("pt-PT", { maximumFractionDigits: m < 10_000 ? 1 : 0 })} km`;
}
