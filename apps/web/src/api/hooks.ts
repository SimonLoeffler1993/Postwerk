import { useEffect, useState } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  AccountDTO,
  AutoReplyDTO,
  AutoReplyInput,
  AddressbookDTO,
  CalendarDTO,
  ContactDTO,
  ContactHitDTO,
  ContactInput,
  EventDTO,
  EventInstanceDTO,
  InvitationDTO,
  PimSettings,
  PimStatusDTO,
  DavAccountDTO,
  DavAccountUpdate,
  EventTimeInput,
  MailboxDTO,
  MeDTO,
  HeaderAnalysisDTO,
  MessageDTO,
  MessageListDTO,
  MessageSummaryDTO,
  NextcloudFileDTO,
  NextcloudLoginDTO,
  NextcloudSettings,
  NextcloudStatusDTO,
  PlaceDTO,
  SavedAttachmentsDTO,
  SetupStatusDTO,
  SnippetDTO,
  UnifiedMessageListDTO,
  UserPrefs,
} from '@postwerk/shared';
import { ALL_ACCOUNTS, DEFAULT_MESSAGE_SORT, UNIFIED_INBOX, UNIFIED_MAX, type MessageSort } from '@postwerk/shared';
import { api } from './client';

export const PAGE_SIZE = 50;

export type ListFilter = 'all' | 'unread' | 'flagged';

export const keys = {
  setup: ['setup'] as const,
  me: ['me'] as const,
  accounts: ['accounts'] as const,
  autoReply: (accountId: string) => ['autoReply', accountId] as const,
  mailboxes: (accountId: string) => ['mailboxes', accountId] as const,
  messages: (accountId: string, mailboxId?: string, filter?: ListFilter, q?: string, sort?: MessageSort) =>
    ['messages', accountId, mailboxId, filter, q, sort && `${sort.field}:${sort.dir}`].filter((x) => x !== undefined),
  message: (accountId: string, messageId: string) => ['message', accountId, messageId] as const,
  messageHeaders: (accountId: string, messageId: string) => ['messageHeaders', accountId, messageId] as const,
  nextcloud: ['nextcloud'] as const,
  pim: ['pim'] as const,
  ncFiles: (path: string) => ['nextcloud', 'files', path] as const,
  calendars: ['calendars'] as const,
  events: (from: string, to: string) => ['events', from, to] as const,
  event: (calId: string, id: string, rid?: string | null) => ['event', calId, id, rid ?? ''] as const,
  addressbooks: ['addressbooks'] as const,
  contacts: (book?: string) => ['contacts', book ?? ''] as const,
  contact: (book: string, id: string) => ['contact', book, id] as const,
  invitation: (accountId: string, messageId: string) => ['invitation', accountId, messageId] as const,
  snippets: ['snippets'] as const,
};

/** Ergebnisse der ordnerübergreifenden Suche */
export const SEARCH_KEY = ['search'] as const;

const acc = (id: string) => `/api/accounts/${encodeURIComponent(id)}`;

export function useSetupStatus() {
  return useQuery({ queryKey: keys.setup, queryFn: () => api.get<SetupStatusDTO>('/api/setup/status'), staleTime: 60_000 });
}

export function useMe(enabled = true) {
  return useQuery({
    queryKey: keys.me,
    queryFn: () => api.get<MeDTO>('/api/auth/me'),
    enabled,
    retry: false,
    staleTime: Infinity,
  });
}

export function useAccounts(enabled = true) {
  return useQuery({ queryKey: keys.accounts, queryFn: () => api.get<AccountDTO[]>('/api/accounts'), enabled });
}

/** Reihenfolge der Postfächer speichern (sofort in der Oberfläche übernommen) */
export function useAccountOrder() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (ids: string[]) => api.put<AccountDTO[]>('/api/accounts/order', { ids }),
    onMutate: (ids) =>
      qc.setQueryData<AccountDTO[]>(keys.accounts, (list) => list && [...list].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))),
    onSuccess: (list) => qc.setQueryData(keys.accounts, list),
    onError: () => void qc.invalidateQueries({ queryKey: keys.accounts }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['messages', ALL_ACCOUNTS] }),
  });
}

const mailboxesQuery = (accountId: string) => ({
  queryKey: keys.mailboxes(accountId),
  queryFn: () => api.get<MailboxDTO[]>(`${acc(accountId)}/mailboxes`),
  staleTime: 30_000,
  refetchInterval: 5 * 60_000,
  retry: 1,
});

export function useMailboxes(accountId: string | undefined) {
  return useQuery({ ...mailboxesQuery(accountId ?? ''), enabled: !!accountId });
}

/** Ordner mehrerer Postfächer: Postfach-ID → Ordner-ID → Ordner */
export function useMailboxMap(accountIds: string[]) {
  const results = useQueries({ queries: accountIds.map(mailboxesQuery) });
  return new Map(accountIds.map((id, i) => [id, new Map(results[i]?.data?.map((m) => [m.id, m]))]));
}

/** Posteingänge aller Postfächer (eigene und Team-Postfächer) für „Alle Posteingänge“ */
export function useAllInboxes(enabled = true) {
  const { data: accounts } = useAccounts(enabled);
  const list = enabled ? (accounts ?? []) : [];
  const results = useQueries({ queries: list.map((a) => mailboxesQuery(a.id)) });
  const inboxes = list.flatMap((account, i) => {
    const inbox = results[i]?.data?.find((m) => m.role === 'inbox');
    return inbox ? [{ account, inbox }] : [];
  });
  return { inboxes, pending: !accounts || results.some((r) => r.isPending) };
}

/** Filter und Sortierung als Query-Parameter */
function listParams(params: URLSearchParams, filter: ListFilter, q: string, sort: MessageSort) {
  if (q) params.set('q', q);
  if (filter === 'unread') params.set('unread', '1');
  if (filter === 'flagged') params.set('flagged', '1');
  if (sort.field !== DEFAULT_MESSAGE_SORT.field || sort.dir !== DEFAULT_MESSAGE_SORT.dir) {
    params.set('sort', sort.field);
    params.set('dir', sort.dir);
  }
  return params;
}

/** Gemeinsame Liste aller Posteingänge; Einträge tragen accountId */
export function useUnifiedInbox(enabled: boolean, filter: ListFilter = 'all', q = '', sort: MessageSort = DEFAULT_MESSAGE_SORT) {
  const { inboxes, pending } = useAllInboxes(enabled);
  const srcs = inboxes.map((x) => `${x.account.id}:${x.inbox.id}`);
  return useInfiniteQuery({
    queryKey: [...keys.messages(ALL_ACCOUNTS, UNIFIED_INBOX, filter, q, sort), srcs.join('|')],
    enabled: enabled && !pending && srcs.length > 0,
    initialPageParam: 0,
    queryFn: async ({ client, pageParam, signal }) => {
      const params = new URLSearchParams({ offset: String(pageParam), limit: String(PAGE_SIZE) });
      for (const s of srcs) params.append('src', s);
      listParams(params, filter, q, sort);
      const list = withoutRemoved(await api.get<UnifiedMessageListDTO>(`/api/messages/unified?${params}`, { signal }));
      syncOpenedFlags(client, list.items);
      return list;
    },
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return last.hasMore && next + PAGE_SIZE <= UNIFIED_MAX ? next : undefined;
    },
    staleTime: 15_000,
    retry: 1,
  });
}

export function useMessages(accountId?: string, mailboxId?: string, filter: ListFilter = 'all', q = '', sort: MessageSort = DEFAULT_MESSAGE_SORT) {
  return useInfiniteQuery({
    queryKey: keys.messages(accountId ?? '', mailboxId ?? '', filter, q, sort),
    enabled: !!accountId && !!mailboxId,
    initialPageParam: 0,
    queryFn: async ({ client, pageParam, signal }) => {
      const params = new URLSearchParams({ mailbox: mailboxId!, offset: String(pageParam), limit: String(PAGE_SIZE) });
      listParams(params, filter, q, sort);
      const list = withoutRemoved(await api.get<MessageListDTO>(`${acc(accountId!)}/messages?${params}`, { signal }), accountId);
      syncOpenedFlags(client, list.items, accountId);
      return list;
    },
    getNextPageParam: (last) => (last.hasMore ? last.offset + last.items.length : undefined),
    staleTime: 15_000,
    retry: 1,
  });
}

/**
 * Ordnerübergreifende Suche in einem Postfach (accountId) oder in allen (null); Einträge tragen accountId.
 * Eigener Schlüssel: neue Mails lösen keine erneute Suche über alle Ordner aus.
 */
export function useSearch(
  enabled: boolean,
  accountId: string | null | undefined,
  q: string,
  includeTrash: boolean,
  filter: ListFilter = 'all',
  sort: MessageSort = DEFAULT_MESSAGE_SORT,
) {
  return useInfiniteQuery({
    queryKey: [...SEARCH_KEY, accountId ?? ALL_ACCOUNTS, q, includeTrash, filter, `${sort.field}:${sort.dir}`],
    enabled: enabled && !!q && accountId !== undefined,
    initialPageParam: 0,
    queryFn: async ({ client, pageParam, signal }) => {
      const params = new URLSearchParams({ offset: String(pageParam), limit: String(PAGE_SIZE) });
      if (accountId) params.set('account', accountId);
      if (includeTrash) params.set('trash', '1');
      listParams(params, filter, q, sort);
      const list = withoutRemoved(await api.get<UnifiedMessageListDTO>(`/api/messages/search?${params}`, { signal }));
      syncOpenedFlags(client, list.items);
      return list;
    },
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return last.hasMore && last.items.length > 0 && next + PAGE_SIZE <= UNIFIED_MAX ? next : undefined;
    },
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useMessage(accountId?: string, messageId?: string, remote = false) {
  return useQuery({
    queryKey: [...keys.message(accountId ?? '', messageId ?? ''), remote],
    queryFn: () =>
      api.get<MessageDTO>(`${acc(accountId!)}/messages/${encodeURIComponent(messageId!)}${remote ? '?remote=1' : ''}`),
    enabled: !!accountId && !!messageId,
    staleTime: 5 * 60_000,
    retry: 1,
  });
}

/** Header einer Nachricht samt Analyse – wird erst geladen, wenn der Dialog offen ist */
export function useMessageHeaders(accountId: string, messageId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.messageHeaders(accountId, messageId),
    queryFn: () => api.get<HeaderAnalysisDTO>(`${acc(accountId)}/messages/${encodeURIComponent(messageId)}/headers`),
    enabled,
    staleTime: 10 * 60_000,
    retry: 1,
  });
}

/* ------------------------- Cache-Helfer (optimistisch) ------------------------- */

type ListData = InfiniteData<MessageListDTO, number>;

/** Listen-Caches eines Postfachs plus gemeinsame Liste und Suche (dort nur Einträge dieses Postfachs) */
function updateLists(qc: QueryClient, accountId: string, fn: (p: MessageListDTO, hit: (m: MessageSummaryDTO) => boolean) => MessageListDTO, ids: Set<string>) {
  const apply = (unified: boolean) => (data: ListData | undefined) =>
    data
      ? { ...data, pages: data.pages.map((p) => fn(p, (m) => ids.has(m.id) && (!unified || m.accountId === accountId))) }
      : data;
  qc.setQueriesData<ListData>({ queryKey: ['messages', accountId] }, apply(false));
  if (accountId !== ALL_ACCOUNTS) qc.setQueriesData<ListData>({ queryKey: ['messages', ALL_ACCOUNTS] }, apply(true));
  qc.setQueriesData<ListData>({ queryKey: SEARCH_KEY }, apply(true));
}

/** Listen eines Postfachs und die gemeinsame Liste neu laden */
export function invalidateMessages(qc: QueryClient, accountId: string) {
  void qc.invalidateQueries({ queryKey: ['messages', accountId] });
  void qc.invalidateQueries({ queryKey: ['messages', ALL_ACCOUNTS] });
}

export function patchMessagesInCache(qc: QueryClient, accountId: string, ids: string[], patch: Partial<MessageSummaryDTO>) {
  updateLists(qc, accountId, (p, hit) => ({ ...p, items: p.items.map((m) => (hit(m) ? { ...m, ...patch } : m)) }), new Set(ids));
  for (const id of ids) {
    qc.setQueriesData<MessageDTO>({ queryKey: ['message', accountId, id] }, (m) => (m ? { ...m, ...patch } : m));
  }
}

/**
 * Gelesen/Gekennzeichnet aus einer frisch geladenen Liste in bereits geladene Nachrichten übernehmen.
 * So kommen Änderungen anderer Geräte an, ohne die Nachricht samt Anhängen neu vom Server zu holen.
 */
function syncOpenedFlags(qc: QueryClient, items: MessageSummaryDTO[], accountId?: string) {
  for (const { id, seen, flagged, accountId: own } of items) {
    qc.setQueriesData<MessageDTO>({ queryKey: keys.message(own ?? accountId ?? '', id) }, (m) =>
      m && (m.seen !== seen || m.flagged !== flagged) ? { ...m, seen, flagged } : undefined,
    );
  }
}

export function removeMessagesFromCache(qc: QueryClient, accountId: string, ids: string[]) {
  updateLists(
    qc,
    accountId,
    (p, hit) => ({ ...p, total: Math.max(0, p.total - p.items.filter(hit).length), items: p.items.filter((m) => !hit(m)) }),
    new Set(ids),
  );
}

/**
 * Nachrichten, die gerade gelöscht oder verschoben werden, je Postfach. Der Server liefert sie bis dahin noch mit.
 * Sie bleiben ausgeblendet, bis alle Aktionen des Postfachs fertig sind – sonst brächte eine früher
 * gestartete Abfrage bereits gelöschte Nachrichten kurz zurück.
 */
const removals = new Map<string, { running: number; ids: Set<string> }>();

/** Frisch geladene Liste ohne Nachrichten, die gerade entfernt werden */
function withoutRemoved<T extends { items: MessageSummaryDTO[]; total: number }>(list: T, accountId?: string): T {
  if (!removals.size) return list;
  const items = list.items.filter((m) => !removals.get(m.accountId ?? accountId ?? '')?.ids.has(m.id));
  const removed = list.items.length - items.length;
  return removed ? { ...list, items, total: Math.max(0, list.total - removed) } : list;
}

export function adjustUnread(qc: QueryClient, accountId: string, mailboxId: string, delta: number) {
  qc.setQueryData<MailboxDTO[]>(keys.mailboxes(accountId), (list) =>
    list?.map((m) => (m.id === mailboxId ? { ...m, unread: Math.max(0, m.unread + delta) } : m)),
  );
}

/* ---------------------------------- Mutationen ---------------------------------- */

export function useFlagMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { accountId: string; ids: string[]; seen?: boolean; flagged?: boolean; mailboxId?: string }) =>
      api.post(`${acc(v.accountId)}/messages/flags`, { ids: v.ids, seen: v.seen, flagged: v.flagged }),
    onMutate: (v) => {
      const patch: Partial<MessageSummaryDTO> = {};
      if (v.seen !== undefined) patch.seen = v.seen;
      if (v.flagged !== undefined) patch.flagged = v.flagged;
      patchMessagesInCache(qc, v.accountId, v.ids, patch);
      if (v.seen !== undefined && v.mailboxId) adjustUnread(qc, v.accountId, v.mailboxId, v.seen ? -v.ids.length : v.ids.length);
    },
    onSettled: (_d, _e, v) => {
      void qc.invalidateQueries({ queryKey: keys.mailboxes(v.accountId) });
    },
    onError: (_e, v) => {
      invalidateMessages(qc, v.accountId);
      void qc.invalidateQueries({ queryKey: SEARCH_KEY });
      for (const id of v.ids) void qc.invalidateQueries({ queryKey: keys.message(v.accountId, id) });
    },
  });
}

/** Nachrichten sofort aus den Listen nehmen; neu geladen wird erst, wenn keine Entfernung im Postfach mehr läuft */
function useRemovalMutation<V extends { accountId: string; ids: string[] }>(mutationFn: (v: V) => Promise<unknown>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn,
    onMutate: async ({ accountId, ids }: V) => {
      const entry = removals.get(accountId) ?? { running: 0, ids: new Set<string>() };
      entry.running++;
      for (const id of ids) entry.ids.add(id);
      removals.set(accountId, entry);
      // Laufende Abfragen können die Nachrichten schon geladen haben
      const cancelled = [['messages', accountId], ['messages', ALL_ACCOUNTS], SEARCH_KEY].map((queryKey) => qc.cancelQueries({ queryKey }));
      removeMessagesFromCache(qc, accountId, ids);
      await Promise.all(cancelled);
    },
    onError: (_e, { accountId, ids }) => {
      for (const id of ids) removals.get(accountId)?.ids.delete(id);
    },
    onSettled: (_d, _e, { accountId }) => {
      const entry = removals.get(accountId);
      if (entry && --entry.running > 0) return;
      removals.delete(accountId);
      invalidateMessages(qc, accountId);
      void qc.invalidateQueries({ queryKey: SEARCH_KEY });
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
    },
  });
}

export function useMoveMutation() {
  return useRemovalMutation((v: { accountId: string; ids: string[]; targetMailboxId: string }) =>
    api.post(`${acc(v.accountId)}/messages/move`, { ids: v.ids, targetMailboxId: v.targetMailboxId }),
  );
}

export function useDeleteMutation() {
  return useRemovalMutation((v: { accountId: string; ids: string[]; permanent?: boolean }) =>
    api.post(`${acc(v.accountId)}/messages/delete`, { ids: v.ids, permanent: v.permanent }),
  );
}

export function usePrefsMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<UserPrefs>) => api.put<UserPrefs>('/api/auth/prefs', patch),
    onMutate: (patch) => {
      qc.setQueryData<MeDTO>(keys.me, (me) => (me ? { ...me, prefs: { ...me.prefs, ...patch } } : me));
    },
    onSuccess: (prefs) => qc.setQueryData<MeDTO>(keys.me, (me) => (me ? { ...me, prefs } : me)),
  });
}

export const accountUrl = acc;

/* ------------------------ Abwesenheitsassistent ------------------------ */

const fetchAutoReply = (accountId: string) => api.get<AutoReplyDTO>(`${acc(accountId)}/auto-reply`);

export function useAutoReply(accountId: string) {
  // immer frisch: die Zahl der benachrichtigten Absender ändert sich im Hintergrund
  return useQuery({ queryKey: keys.autoReply(accountId), queryFn: () => fetchAutoReply(accountId), staleTime: 0 });
}

export function useSaveAutoReply(accountId: string) {
  const qc = useQueryClient();
  return useMutation({
    /** null = ausschalten, übrige Einstellungen behalten */
    mutationFn: async (input: AutoReplyInput | null) =>
      api.put<AutoReplyDTO>(`${acc(accountId)}/auto-reply`, input ?? { ...(await fetchAutoReply(accountId)), enabled: false }),
    onSuccess: (data) => {
      qc.setQueryData(keys.autoReply(accountId), data);
      return qc.invalidateQueries({ queryKey: keys.accounts });
    },
  });
}

/* ------------------------------ Nextcloud ------------------------------ */

/** Verbindungsstatus, Einstellungen und Größenlimits für Anhänge */
/** Inhalt eines Nextcloud-Ordners (Dateiauswahl beim Verfassen) */
export function useNextcloudFiles(path: string, enabled = true) {
  return useQuery({
    queryKey: keys.ncFiles(path),
    queryFn: () => api.get<NextcloudFileDTO[]>(`/api/nextcloud/files?path=${encodeURIComponent(path)}`),
    enabled,
    staleTime: 30_000,
  });
}

/** Anhänge einer Nachricht in einem Nextcloud-Ordner speichern */
export function useSaveAttachments(accountId: string, messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { attachmentIds: string[]; folder: string }) =>
      api.post<SavedAttachmentsDTO>(`${accountUrl(accountId)}/messages/${encodeURIComponent(messageId)}/attachments/save`, input),
    onSuccess: (r) => void qc.invalidateQueries({ queryKey: keys.ncFiles(r.folder) }),
  });
}

export function useNextcloud(enabled = true) {
  return useQuery({
    queryKey: keys.nextcloud,
    queryFn: () => api.get<NextcloudStatusDTO>('/api/nextcloud'),
    enabled,
    staleTime: 60_000,
  });
}

/** Login Flow v2 starten: liefert die Anmeldeseite der Nextcloud und eine Flow-ID zum Nachfragen */
export function useNextcloudConnect() {
  return useMutation({
    mutationFn: (input: { serverUrl: string; allowSelfSigned?: boolean }) => api.post<NextcloudLoginDTO>('/api/nextcloud/login', input),
  });
}

export function pollNextcloudLogin(flowId: string) {
  return api.post<{ done: boolean }>(`/api/nextcloud/login/${encodeURIComponent(flowId)}/poll`);
}

export function useNextcloudSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (settings: NextcloudSettings) => api.put<NextcloudSettings>('/api/nextcloud/settings', settings),
    onSuccess: (settings) =>
      qc.setQueryData<NextcloudStatusDTO>(keys.nextcloud, (st) => (st ? { ...st, settings } : st)),
  });
}

export function useNextcloudDisconnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.del('/api/nextcloud'),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: keys.nextcloud });
      invalidatePim(qc);
    },
  });
}

/* ------------------------- Kalender & Kontakte: Quellen ------------------------- */

/** Verfügbare Quellen (Nextcloud, CalDAV-/CardDAV-Konten) und Einstellungen */
export function usePim(enabled = true) {
  return useQuery({ queryKey: keys.pim, queryFn: () => api.get<PimStatusDTO>('/api/pim'), enabled, staleTime: 60_000 });
}

/** Kalender-/Kontakt-Einstellungen teilweise speichern */
export function usePimSettings() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (patch: Partial<PimSettings>) => api.put<PimSettings>('/api/pim/settings', patch),
    onMutate: (patch) => qc.setQueryData<PimStatusDTO>(keys.pim, (st) => (st ? { ...st, settings: { ...st.settings, ...patch } } : st)),
    onSettled: () => qc.invalidateQueries({ queryKey: keys.pim }),
  });
}

/** Nach Änderungen an den Quellen: alles rund um Kalender und Kontakte neu laden */
function invalidatePim(qc: ReturnType<typeof useQueryClient>) {
  for (const key of [keys.pim, keys.calendars, ['events'], ['event'], keys.addressbooks, ['contacts'], ['contact'], ['contactByEmail']]) {
    void qc.invalidateQueries({ queryKey: key });
  }
}

export function useDavAccountSave() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: DavAccountUpdate & { id?: string }) =>
      id ? api.put<DavAccountDTO>(`/api/dav-accounts/${encodeURIComponent(id)}`, input) : api.post<DavAccountDTO>('/api/dav-accounts', input),
    onSuccess: () => invalidatePim(qc),
  });
}

export function useDavAccountRediscover() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post<DavAccountDTO>(`/api/dav-accounts/${encodeURIComponent(id)}/rediscover`),
    onSuccess: () => invalidatePim(qc),
  });
}

export function useDavAccountDelete() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del(`/api/dav-accounts/${encodeURIComponent(id)}`),
    onSuccess: () => invalidatePim(qc),
  });
}

/* ------------------------------- Kalender ------------------------------- */

const calUrl = (calId: string) => `/api/calendars/${encodeURIComponent(calId)}/events`;

export function useCalendars(enabled = true) {
  return useQuery({ queryKey: keys.calendars, queryFn: () => api.get<CalendarDTO[]>('/api/calendars'), enabled, staleTime: 60_000 });
}

export function useEvents(from: string, to: string, enabled = true) {
  return useQuery({
    queryKey: keys.events(from, to),
    queryFn: () => api.get<EventInstanceDTO[]>(`/api/calendars/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    enabled,
    placeholderData: (prev) => prev,
    refetchInterval: 5 * 60_000,
    staleTime: 30_000,
  });
}

export function useEvent(calId: string | undefined, id: string | undefined, recurrenceId?: string | null) {
  return useQuery({
    queryKey: keys.event(calId ?? '', id ?? '', recurrenceId),
    queryFn: () => api.get<EventDTO>(`${calUrl(calId!)}/${encodeURIComponent(id!)}${recurrenceId ? `?recurrenceId=${encodeURIComponent(recurrenceId)}` : ''}`),
    enabled: !!calId && !!id,
    staleTime: 0,
  });
}

export interface EventSaveInput {
  event: Record<string, unknown>;
  calendarId?: string;
  scope?: 'all' | 'this';
  recurrenceId?: string | null;
  invite?: { accountId: string; identityId?: string } | null;
  etag?: string;
}

export function useSaveEvent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ calId, id, body }: { calId: string; id?: string; body: EventSaveInput }) =>
      id
        ? api.put<{ event: EventDTO; inviteError?: string }>(`${calUrl(calId)}/${encodeURIComponent(id)}`, body)
        : api.post<{ event: EventDTO; inviteError?: string }>(calUrl(calId), body),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['events'] });
      void qc.invalidateQueries({ queryKey: ['event'] });
    },
  });
}

/** Nur Beginn/Ende eines Termins ändern (Ziehen im Kalender), sofort in der Ansicht übernommen */
export function useMoveEvent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ calId, id, body }: { calId: string; id: string; recurrenceId: string | null; body: EventTimeInput }) =>
      api.patch<{ event: EventDTO; inviteError?: string }>(`${calUrl(calId)}/${encodeURIComponent(id)}/time`, body),
    onMutate: async ({ calId, id, recurrenceId, body }) => {
      await qc.cancelQueries({ queryKey: ['events'] });
      const before = qc.getQueriesData<EventInstanceDTO[]>({ queryKey: ['events'] });
      // Ganztägig: Datumsangaben, sonst ISO-Zeitpunkte (wie vom Server geliefert)
      const iso = (v: string) => (body.allDay ? v : new Date(v).toISOString());
      qc.setQueriesData<EventInstanceDTO[]>({ queryKey: ['events'] }, (list) =>
        list?.map((e) => (e.calendarId === calId && e.id === id && e.recurrenceId === recurrenceId ? { ...e, start: iso(body.start), end: iso(body.end) } : e)),
      );
      return { before };
    },
    onError: (_e, _v, ctx) => {
      for (const [key, data] of ctx?.before ?? []) qc.setQueryData(key, data);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['events'] });
      void qc.invalidateQueries({ queryKey: ['event'] });
    },
  });
}

export function useDeleteEvent() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ calId, id, scope, recurrenceId, notify }: { calId: string; id: string; scope: 'all' | 'this'; recurrenceId?: string | null; notify?: string }) => {
      const q = new URLSearchParams({ scope });
      if (recurrenceId) q.set('recurrenceId', recurrenceId);
      if (notify) q.set('notify', notify);
      return api.del<{ ok: true; inviteError?: string }>(`${calUrl(calId)}/${encodeURIComponent(id)}?${q}`);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['events'] }),
  });
}

/* ------------------------------- Kontakte ------------------------------- */

const bookUrl = (book: string) => `/api/addressbooks/${encodeURIComponent(book)}/contacts`;

export function useAddressbooks(enabled = true) {
  return useQuery({ queryKey: keys.addressbooks, queryFn: () => api.get<AddressbookDTO[]>('/api/addressbooks'), enabled, staleTime: 60_000 });
}

export function useContacts(enabled = true) {
  return useQuery({ queryKey: keys.contacts(), queryFn: () => api.get<ContactDTO[]>('/api/contacts'), enabled, staleTime: 30_000 });
}

export function useContact(book: string | undefined, id: string | undefined) {
  return useQuery({
    queryKey: keys.contact(book ?? '', id ?? ''),
    queryFn: () => api.get<ContactDTO>(`${bookUrl(book!)}/${encodeURIComponent(id!)}`),
    enabled: !!book && !!id,
  });
}

export function useContactByEmail(address: string | undefined, enabled = true) {
  return useQuery({
    queryKey: ['contactByEmail', address?.toLowerCase() ?? ''],
    queryFn: () => api.get<{ contact: ContactDTO | null }>(`/api/contacts/by-email?address=${encodeURIComponent(address!)}`),
    enabled: !!address && enabled,
    staleTime: 60_000,
  });
}

export function searchContacts(q: string, signal?: AbortSignal) {
  return api.get<ContactHitDTO[]>(`/api/contacts/search?q=${encodeURIComponent(q)}`, { signal });
}

/** Wert erst übernehmen, wenn er sich eine Weile nicht geändert hat */
function useDebounced(value: string, ms: number): string {
  const [v, setV] = useState(value);
  useEffect(() => {
    const h = setTimeout(() => setV(value), ms);
    return () => clearTimeout(h);
  }, [value, ms]);
  return v;
}

/** Orts-Vorschläge: Anschriften aus Kontakten und – sparsam abgefragt – der Kartendienst */
export function usePlaceSuggestions(text: string, lang: string, active: boolean): { contacts: PlaceDTO[]; map: PlaceDTO[] } {
  const { data: pim } = usePim();
  const quick = useDebounced(text, 200);
  const slow = useDebounced(text, 400);
  const contactsOn = active && !!pim?.contacts && text.length >= 2 && quick.length >= 2;
  const mapOn = active && text.length >= 4 && slow.length >= 4;
  const contacts = useQuery({
    queryKey: ['contactPlaces', quick.toLowerCase()],
    queryFn: ({ signal }) => api.get<PlaceDTO[]>(`/api/contacts/places?q=${encodeURIComponent(quick)}`, { signal }),
    enabled: contactsOn,
    staleTime: 60_000,
    placeholderData: (prev) => prev,
  });
  const map = useQuery({
    queryKey: ['places', lang, slow.toLowerCase()],
    queryFn: ({ signal }) => api.get<PlaceDTO[]>(`/api/places?q=${encodeURIComponent(slow)}&lang=${encodeURIComponent(lang)}`, { signal }),
    enabled: mapOn,
    staleTime: 60 * 60_000,
    retry: false,
    placeholderData: (prev) => prev,
  });
  return { contacts: (contactsOn && contacts.data) || NO_PLACES, map: (mapOn && map.data) || NO_PLACES };
}
const NO_PLACES: PlaceDTO[] = [];

export function useSaveContact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ book, id, input, etag }: { book: string; id?: string; input: ContactInput; etag?: string }) =>
      id ? api.put<ContactDTO>(`${bookUrl(book)}/${encodeURIComponent(id)}`, { ...input, etag }) : api.post<ContactDTO>(bookUrl(book), input),
    onSuccess: (c) => qc.setQueryData(keys.contact(c.addressbookId, c.id), c),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['contacts'] });
      void qc.invalidateQueries({ queryKey: ['contactByEmail'] });
    },
  });
}

export function useDeleteContact() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ book, id }: { book: string; id: string }) => api.del(`${bookUrl(book)}/${encodeURIComponent(id)}`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['contacts'] });
      void qc.invalidateQueries({ queryKey: ['contactByEmail'] });
    },
  });
}

/* ------------------------------ Einladungen ------------------------------ */

export function useInvitation(accountId: string, messageId: string, enabled: boolean) {
  return useQuery({
    queryKey: keys.invitation(accountId, messageId),
    queryFn: () => api.get<InvitationDTO>(`${acc(accountId)}/messages/${encodeURIComponent(messageId)}/invitation`),
    enabled,
    retry: false,
  });
}

export function useRespondInvitation(accountId: string, messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { partstat: 'ACCEPTED' | 'TENTATIVE' | 'DECLINED'; calendarId?: string; comment?: string }) =>
      api.post<{ ok: true; eventId: string | null }>(`${acc(accountId)}/messages/${encodeURIComponent(messageId)}/invitation/respond`, body),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.invitation(accountId, messageId) });
      void qc.invalidateQueries({ queryKey: ['events'] });
    },
  });
}

/** Angeforderte Lesebestätigung senden oder ignorieren – markiert die Nachricht als beantwortet */
export function useMdnMutation(accountId: string, messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { action: 'send' | 'ignore'; automatic?: boolean }) =>
      api.post<{ ok: true }>(`${acc(accountId)}/messages/${encodeURIComponent(messageId)}/mdn`, body),
    onSuccess: () => patchMessagesInCache(qc, accountId, [messageId], { mdnSent: true }),
  });
}

export function useApplyInvitation(accountId: string, messageId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<{ ok: true; changed: boolean }>(`${acc(accountId)}/messages/${encodeURIComponent(messageId)}/invitation/apply`),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: keys.invitation(accountId, messageId) });
      void qc.invalidateQueries({ queryKey: ['events'] });
    },
  });
}

/* ----------------------------- Textbausteine ----------------------------- */

export function useSnippets() {
  return useQuery({ queryKey: keys.snippets, queryFn: () => api.get<SnippetDTO[]>('/api/snippets'), staleTime: 5 * 60_000 });
}

export function useSaveSnippet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name, html }: { id?: string; name: string; html: string }) =>
      id ? api.put<SnippetDTO>(`/api/snippets/${encodeURIComponent(id)}`, { name, html }) : api.post<SnippetDTO>('/api/snippets', { name, html }),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.snippets }),
  });
}

/** Zählt eine Verwendung; der Cache wird sofort angepasst, damit die Reihenfolge beim nächsten Öffnen stimmt */
export function useSnippetUsed() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.post(`/api/snippets/${encodeURIComponent(id)}/use`, {}),
    onMutate: (id) => {
      const now = new Date().toISOString();
      qc.setQueryData<SnippetDTO[]>(keys.snippets, (list) =>
        list?.map((s) => (s.id === id ? { ...s, useCount: s.useCount + 1, lastUsedAt: now } : s)),
      );
    },
  });
}

export function useDeleteSnippet() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.del(`/api/snippets/${encodeURIComponent(id)}`),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.snippets }),
  });
}
