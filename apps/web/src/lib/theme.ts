import { useSyncExternalStore } from 'react';
import type { UserPrefs } from '@postwerk/shared';

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function shade(hex: string, factor: number): string {
  const [r, g, b] = hexToRgb(hex).map((c) => Math.round(factor < 0 ? c * (1 + factor) : c + (255 - c) * factor));
  return `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('')}`;
}

function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

let mql: MediaQueryList | null = null;
let current: Pick<UserPrefs, 'theme' | 'accent' | 'density'> | null = null;

function resolvedTheme(theme: UserPrefs['theme']): 'light' | 'dark' {
  if (theme !== 'system') return theme;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Setzt Farbschema, Akzentfarbe (inkl. abgeleiteter Töne) und Dichte */
export function applyTheme(p: Pick<UserPrefs, 'theme' | 'accent' | 'density'>) {
  current = p;
  const root = document.documentElement;
  const mode = resolvedTheme(p.theme);
  root.dataset.theme = mode;
  root.dataset.density = p.density;

  // Im Dunkelmodus Akzent etwas aufhellen, damit Text-Akzente lesbar bleiben
  const accent = mode === 'dark' ? shade(p.accent, 0.25) : p.accent;
  const [r, g, b] = hexToRgb(accent);
  root.style.setProperty('--accent', accent);
  root.style.setProperty('--accent-hover', shade(accent, -0.12));
  root.style.setProperty('--accent-pressed', shade(accent, -0.24));
  root.style.setProperty('--accent-soft', `rgba(${r}, ${g}, ${b}, ${mode === 'dark' ? 0.22 : 0.12})`);
  root.style.setProperty('--accent-softer', `rgba(${r}, ${g}, ${b}, ${mode === 'dark' ? 0.12 : 0.06})`);
  root.style.setProperty('--accent-contrast', luminance(accent) > 0.45 ? '#111111' : '#ffffff');

  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', accent);
  localStorage.setItem('pw.theme', JSON.stringify(p));

  if (!mql) {
    mql = window.matchMedia('(prefers-color-scheme: dark)');
    mql.addEventListener('change', () => current && current.theme === 'system' && applyTheme(current));
  }
}

/** Vor dem ersten Render (verhindert Aufblitzen) */
export function applyStoredTheme() {
  try {
    const stored = localStorage.getItem('pw.theme');
    applyTheme(stored ? JSON.parse(stored) : { theme: 'system', accent: '#0F6E78', density: 'comfortable' });
  } catch {
    applyTheme({ theme: 'system', accent: '#0F6E78', density: 'comfortable' });
  }
}

function subscribeTheme(cb: () => void) {
  const mo = new MutationObserver(cb);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => mo.disconnect();
}
const isDarkTheme = () => document.documentElement.dataset.theme === 'dark';

/** Ist gerade das dunkle Farbschema aktiv? Reagiert auf Umschalten. */
export const useIsDark = () => useSyncExternalStore(subscribeTheme, isDarkTheme);

export const ACCENTS = [
  { name: 'Petrol', value: '#0F6E78' },
  { name: 'Ozean', value: '#1D5FBF' },
  { name: 'Indigo', value: '#5B4BC4' },
  { name: 'Aubergine', value: '#7A2E6E' },
  { name: 'Weinrot', value: '#9F1D35' },
  { name: 'Terrakotta', value: '#B4472A' },
  { name: 'Waldgrün', value: '#2F7D32' },
  { name: 'Graphit', value: '#3F4752' },
];
