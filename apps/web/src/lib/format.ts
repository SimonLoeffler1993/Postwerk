import type { AddressDTO, MailboxDTO, MessageSummaryDTO } from '@postwerk/shared';
import i18n from '../i18n';

export const locale = () => (i18n.language === 'en' ? 'en-GB' : 'de-DE');

function startOfDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Kurzformat für die Liste: Uhrzeit (heute), Wochentag (diese Woche), Datum */
export function formatListDate(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const diffDays = (startOfDay(now).getTime() - startOfDay(d).getTime()) / 86_400_000;
  if (diffDays === 0) return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  if (diffDays > 0 && diffDays < 7)
    return d.toLocaleDateString(locale(), { weekday: 'short' }) + ' ' + d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  if (d.getFullYear() === now.getFullYear()) return d.toLocaleDateString(locale(), { day: '2-digit', month: '2-digit' });
  return d.toLocaleDateString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function formatFullDate(iso: string): string {
  return new Date(iso).toLocaleString(locale(), {
    weekday: 'short',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function dateGroup(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const today = startOfDay(now).getTime();
  const day = startOfDay(d).getTime();
  const diff = (today - day) / 86_400_000;
  if (diff <= 0) return 'today';
  if (diff === 1) return 'yesterday';
  const weekday = (now.getDay() + 6) % 7; // Montag = 0
  if (diff <= weekday) return 'thisWeek';
  if (diff <= weekday + 7) return 'lastWeek';
  if (d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear()) return 'thisMonth';
  return 'older';
}

export function groupMessages(items: MessageSummaryDTO[]): { group: string; items: MessageSummaryDTO[] }[] {
  const out: { group: string; items: MessageSummaryDTO[] }[] = [];
  for (const m of items) {
    const g = dateGroup(m.date);
    if (!out.length || out[out.length - 1].group !== g) out.push({ group: g, items: [] });
    out[out.length - 1].items.push(m);
  }
  return out;
}

export function displayName(a?: AddressDTO): string {
  if (!a) return i18n.t('common.unknown');
  return a.name?.trim() || a.address;
}

export function initials(nameOrAddr: string): string {
  const clean = nameOrAddr.replace(/<.*>/, '').replace(/["']/g, '').trim();
  const base = clean.includes('@') ? clean.split('@')[0] : clean;
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const AVATAR_COLORS = ['#0F6E78', '#6D4AFF', '#C2410C', '#2F7D32', '#9F1D35', '#1D4ED8', '#A16207', '#7C3AED', '#0E7490', '#B45309', '#BE185D', '#4D7C0F'];

export function colorFor(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function mailboxLabel(m: Pick<MailboxDTO, 'role' | 'name'>): string {
  return m.role ? i18n.t(`roles.${m.role}`) : m.name;
}

/** Baum aus flacher Ordnerliste (Rollen-Ordner oben, Rest alphabetisch) */
export interface FolderNode {
  mailbox: MailboxDTO;
  children: FolderNode[];
  depth: number;
}

export function buildFolderTree(list: MailboxDTO[]): FolderNode[] {
  const byId = new Map(list.map((m) => [m.id, { mailbox: m, children: [] as FolderNode[], depth: 0 }]));
  const roots: FolderNode[] = [];
  for (const node of byId.values()) {
    const parent = node.mailbox.parentId ? byId.get(node.mailbox.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const setDepth = (nodes: FolderNode[], depth: number) => {
    for (const n of nodes) {
      n.depth = depth;
      setDepth(n.children, depth + 1);
    }
  };
  setDepth(roots, 0);
  return roots;
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function isValidEmail(s: string): boolean {
  return /^[^\s@<>()[\],;:"]+@[^\s@<>()[\],;:"]+\.[^\s@<>()[\],;:"]+$/.test(s.trim());
}
