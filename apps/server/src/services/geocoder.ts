import { z } from 'zod';
import type { PlaceDTO } from '@postwerk/shared';

const MIN_LENGTH = 4;
const LIMIT = 5;
const TTL_MS = 24 * 3_600_000;
const MAX_ENTRIES = 500;
/** Nach einem Fehler bzw. einer Drosselung so lange nicht mehr anfragen */
const PAUSE_MS = 60_000;
/** Andere Sprachen lehnt Photon mit HTTP 400 ab */
const LANGS = new Set(['de', 'en', 'fr']);

const featureSchema = z.object({
  properties: z.object({
    type: z.string().optional(),
    name: z.string().optional(),
    street: z.string().optional(),
    housenumber: z.string().optional(),
    postcode: z.string().optional(),
    city: z.string().optional(),
    district: z.string().optional(),
    locality: z.string().optional(),
    state: z.string().optional(),
    country: z.string().optional(),
    countrycode: z.string().optional(),
  }),
});
const responseSchema = z.object({ features: z.array(featureSchema) });
type Properties = z.infer<typeof featureSchema>['properties'];

/** Treffer als lesbare Anschrift: „Brandenburger Tor, Pariser Platz 1, 10117 Berlin“ */
export function formatPlace(p: Properties): string {
  // in Orten ohne Straßennamen gehört die Hausnummer zum Ortsteil
  const street = p.street ?? (p.type === 'street' ? p.name : p.housenumber ? (p.locality ?? p.district ?? p.city) : undefined);
  const parts = [
    p.name !== street ? p.name : undefined,
    [street, street && p.housenumber].filter(Boolean).join(' '),
    // bei Orten selbst fehlt `city`; das Bundesland unterscheidet gleichnamige
    p.city ? [p.postcode, p.city].filter(Boolean).join(' ') : p.state,
    p.countrycode?.toUpperCase() !== 'DE' ? p.country : undefined,
  ];
  return [...new Set(parts.filter(Boolean))].join(', ');
}

/**
 * Adresssuche über einen Photon-Server (OpenStreetMap). Der öffentliche Server ist nur für gelegentliche
 * Suchen gedacht, deshalb Zwischenspeicher und Pause nach Fehlern. Fehler ergeben einfach keine Vorschläge.
 */
export class Geocoder {
  private cache = new Map<string, { at: number; places: PlaceDTO[] }>();
  private pausedUntil = 0;

  constructor(
    /** leer = abgeschaltet */
    private baseUrl: string,
    private log?: { warn: (obj: object, msg: string) => void },
    private timeoutMs = 4000,
  ) {}

  async search(query: string, language?: string): Promise<PlaceDTO[]> {
    const q = query.trim().replace(/\s+/g, ' ');
    if (!this.baseUrl || q.length < MIN_LENGTH) return [];
    const lang = language && LANGS.has(language) ? language : 'de';
    const key = `${lang}|${q.toLowerCase()}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.places;
    if (Date.now() < this.pausedUntil) return [];
    try {
      const params = new URLSearchParams({ q, limit: String(LIMIT), lang });
      const res = await fetch(`${this.baseUrl.replace(/\/+$/, '')}/api/?${params}`, {
        headers: { 'User-Agent': 'Postwerk' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { features } = responseSchema.parse(await res.json());
      const labels = new Set(features.map((f) => formatPlace(f.properties)).filter(Boolean));
      const places = [...labels].map((label) => ({ label }));
      this.cache.delete(key);
      this.cache.set(key, { at: Date.now(), places });
      if (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
      return places;
    } catch (err) {
      this.pausedUntil = Date.now() + PAUSE_MS;
      // ohne Suchtext protokollieren
      this.log?.warn({ err: (err as Error).message }, 'Adresssuche nicht verfügbar');
      return [];
    }
  }
}
