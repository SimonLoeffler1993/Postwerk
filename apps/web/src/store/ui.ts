import { create } from 'zustand';
import type { MessageDTO } from '@postwerk/shared';
import type { ListFilter } from '../api/hooks';

export type ComposeMode = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft';

export interface ComposeState {
  key: number;
  mode: ComposeMode;
  accountId: string;
  source?: MessageDTO;
  /** vorbelegte Empfänger (z.B. mailto:) */
  to?: string;
  maximized?: boolean;
}

export interface Toast {
  id: number;
  text: string;
  kind?: 'info' | 'error';
  action?: { label: string; run: () => void };
}

export interface DialogRequest {
  title: string;
  message?: string;
  input?: { label: string; value?: string };
  confirmLabel?: string;
  danger?: boolean;
  resolve: (value: string | boolean | null) => void;
}

interface UiState {
  selected: Set<string>;
  anchorId: string | null;
  filter: ListFilter;
  search: string;
  compose: ComposeState | null;
  toasts: Toast[];
  dialog: DialogRequest | null;
  settingsOpen: string | null;
  shortcutsOpen: boolean;
  collapsedAccounts: Record<string, boolean>;
  collapsedFolders: Record<string, boolean>;
  online: boolean;
  accountStatus: Record<string, { status: string; error?: string }>;
  mobileView: 'folders' | 'list' | 'message';
  /** IDs der aktuell sichtbaren Liste (für Nächste/Vorherige) */
  visibleIds: string[];

  setVisibleIds: (ids: string[]) => void;
  setSelected: (ids: Set<string>, anchor?: string | null) => void;
  clearSelection: () => void;
  setFilter: (f: ListFilter) => void;
  setSearch: (q: string) => void;
  openCompose: (c: Omit<ComposeState, 'key'>) => void;
  closeCompose: () => void;
  setComposeMaximized: (v: boolean) => void;
  toast: (text: string, opts?: Omit<Toast, 'id' | 'text'>) => void;
  dismissToast: (id: number) => void;
  setDialog: (d: DialogRequest | null) => void;
  openSettings: (section?: string | null) => void;
  setShortcutsOpen: (v: boolean) => void;
  toggleAccount: (id: string) => void;
  toggleFolder: (key: string) => void;
  setOnline: (v: boolean) => void;
  setAccountStatus: (id: string, status: string, error?: string) => void;
  setMobileView: (v: UiState['mobileView']) => void;
}

const persisted = <T,>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};

let toastId = 0;

export const useUi = create<UiState>((set, get) => ({
  selected: new Set(),
  anchorId: null,
  filter: 'all',
  search: '',
  compose: null,
  toasts: [],
  dialog: null,
  settingsOpen: null,
  shortcutsOpen: false,
  collapsedAccounts: persisted('pw.collapsedAccounts', {}),
  collapsedFolders: persisted('pw.collapsedFolders', {}),
  online: true,
  accountStatus: {},
  mobileView: 'list',
  visibleIds: [],

  setVisibleIds: (visibleIds) => set({ visibleIds }),
  setSelected: (ids, anchor) => set({ selected: ids, anchorId: anchor === undefined ? get().anchorId : anchor }),
  clearSelection: () => set({ selected: new Set(), anchorId: null }),
  setFilter: (filter) => set({ filter, selected: new Set() }),
  setSearch: (search) => set({ search, selected: new Set() }),
  openCompose: (c) => set({ compose: { ...c, key: Date.now() }, mobileView: 'message' }),
  closeCompose: () => set({ compose: null }),
  setComposeMaximized: (v) => set((s) => (s.compose ? { compose: { ...s.compose, maximized: v } } : {})),
  toast: (text, opts) => {
    const id = ++toastId;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, text, ...opts }] }));
    setTimeout(() => get().dismissToast(id), opts?.action ? 8000 : 4500);
  },
  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
  setDialog: (dialog) => set({ dialog }),
  openSettings: (section = 'accounts') => set({ settingsOpen: section }),
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  toggleAccount: (id) =>
    set((s) => {
      const next = { ...s.collapsedAccounts, [id]: !s.collapsedAccounts[id] };
      localStorage.setItem('pw.collapsedAccounts', JSON.stringify(next));
      return { collapsedAccounts: next };
    }),
  toggleFolder: (key) =>
    set((s) => {
      const next = { ...s.collapsedFolders, [key]: !s.collapsedFolders[key] };
      localStorage.setItem('pw.collapsedFolders', JSON.stringify(next));
      return { collapsedFolders: next };
    }),
  setOnline: (online) => set({ online }),
  setAccountStatus: (id, status, error) => set((s) => ({ accountStatus: { ...s.accountStatus, [id]: { status, error } } })),
  setMobileView: (mobileView) => set({ mobileView }),
}));

/* Promise-basierte Dialoge (Bestätigen / Eingabe) */
export function confirmDialog(opts: Omit<DialogRequest, 'resolve' | 'input'>): Promise<boolean> {
  return new Promise((resolve) =>
    useUi.getState().setDialog({ ...opts, resolve: (v) => resolve(v === true) }),
  );
}

export function promptDialog(opts: Omit<DialogRequest, 'resolve'> & { input: { label: string; value?: string } }): Promise<string | null> {
  return new Promise((resolve) =>
    useUi.getState().setDialog({ ...opts, resolve: (v) => resolve(typeof v === 'string' ? v : null) }),
  );
}

export const toast = (text: string, opts?: Omit<Toast, 'id' | 'text'>) => useUi.getState().toast(text, opts);
