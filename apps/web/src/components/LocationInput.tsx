import { useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BookUser, History, MapPin } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type { EventInstanceDTO, PlaceDTO } from '@postwerk/shared';
import { usePlaceSuggestions } from '../api/hooks';

const RECENT_KEY = 'pw.recentLocations';

function recentLocations(): string[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

export function rememberLocation(location: string) {
  const loc = location.trim();
  if (!loc) return;
  const rest = recentLocations().filter((l) => l.toLowerCase() !== loc.toLowerCase());
  localStorage.setItem(RECENT_KEY, JSON.stringify([loc, ...rest].slice(0, 100)));
}

type Suggestion = PlaceDTO & { kind: 'recent' | 'contact' | 'map' };
const ICONS = { recent: History, contact: BookUser, map: MapPin };

/**
 * Ort eines Termins mit Vorschlägen: frühere Orte, Anschriften aus Kontakten, OpenStreetMap.
 * Freier Text bleibt immer möglich, deshalb ist kein Vorschlag vorausgewählt.
 */
export function LocationInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const listId = useId();
  /** erst beim Tippen öffnen, nicht schon beim Öffnen eines Termins */
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string | null>(null);
  const text = value.trim();
  const { contacts, map } = usePlaceSuggestions(text, i18n.language, open);

  const recent = useMemo(() => {
    if (!open) return [];
    const loaded = qc.getQueriesData<EventInstanceDTO[]>({ queryKey: ['events'] }).flatMap(([, list]) => (list ?? []).map((e) => e.location.trim()));
    return [...recentLocations(), ...loaded].filter(Boolean);
  }, [open, qc]);

  const suggestions = useMemo(() => {
    const q = text.toLowerCase();
    if (!open || !q) return [];
    const seen = new Set([q]);
    const out: Suggestion[] = [];
    const add = (list: PlaceDTO[], kind: Suggestion['kind'], max: number) => {
      let n = 0;
      for (const p of list) {
        const key = p.label.toLowerCase();
        if (n >= max || seen.has(key)) continue;
        seen.add(key);
        out.push({ ...p, kind });
        n++;
      }
    };
    add(recent.filter((l) => l.toLowerCase().includes(q)).map((label) => ({ label })), 'recent', 4);
    add(contacts, 'contact', 4);
    add(map, 'map', 5);
    return out;
  }, [open, text, recent, contacts, map]);

  const visible = suggestions.length > 0;
  const index = suggestions.findIndex((s) => s.label === active);

  const close = () => {
    setOpen(false);
    setActive(null);
  };
  const pick = (s: Suggestion) => {
    onChange(s.label);
    close();
  };

  // Esc schließt nur die Liste – der Dialog hört in der Capture-Phase am document, also vorher abfangen
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      setActive(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [visible]);

  return (
    <div className="location-input">
      <input
        className="input"
        placeholder={t('calendar.location')}
        aria-label={t('calendar.location')}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={visible}
        aria-controls={listId}
        aria-activedescendant={index >= 0 ? `${listId}-${index}` : undefined}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setOpen(true);
          setActive(null);
        }}
        onKeyDown={(e) => {
          if (!visible) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const n = suggestions.length;
            const next = e.key === 'ArrowDown' ? (index + 1) % n : index <= 0 ? n - 1 : index - 1;
            setActive(suggestions[next].label);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (index >= 0) pick(suggestions[index]);
            else close();
          }
        }}
        onBlur={close}
      />
      {visible && (
        <div className="suggestions" onMouseDown={(e) => e.preventDefault()}>
          <div id={listId} role="listbox" aria-label={t('calendar.location')}>
            {suggestions.map((s, i) => {
              const Icon = ICONS[s.kind];
              return (
                <div
                  key={s.label}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === index}
                  ref={i === index ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                  className={`suggestion place${i === index ? ' active' : ''}`}
                  onClick={() => pick(s)}
                >
                  <Icon size={14} aria-hidden />
                  <span>
                    {s.label}
                    {s.detail && <small>{s.detail}</small>}
                  </span>
                </div>
              );
            })}
          </div>
          {suggestions.some((s) => s.kind === 'map') && <div className="place-credit">© OpenStreetMap</div>}
        </div>
      )}
    </div>
  );
}
