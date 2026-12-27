export const CITIES = ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"] as const;
export type City = (typeof CITIES)[number];

const ALIASES: Record<string, City> = {
  bangalore: "Bengaluru",
  blr: "Bengaluru",
  bombay: "Mumbai",
  "new delhi": "Delhi",
  madras: "Chennai",
  poona: "Pune",
};

export function normalizeCity(input: string): City | null {
  const key = input.trim().toLowerCase();
  return CITIES.find((c) => c.toLowerCase() === key) ?? ALIASES[key] ?? null;
}

const SPEED_KMH = 20;

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.lat - a.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(((b.lng - a.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}

export function travelMinutes(from: { lat: number; lng: number }, to: { lat: number; lng: number }): number {
  return Math.ceil((distanceKm(from, to) / SPEED_KMH) * 60);
}

/** True if `now` (read as IST) falls inside an "HH:MM-HH:MM" window, which may cross midnight. */
export function withinHours(openHours: string, now: Date): boolean {
  const [start, end] = openHours.split("-").map((t) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  });
  const ist = new Date(now.getTime() + 330 * 60_000);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}
