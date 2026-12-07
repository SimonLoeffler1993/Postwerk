import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryClient,
} from '@tanstack/react-query';
import type {
  AccountDTO,
  MailboxDTO,
  MeDTO,
  MessageDTO,
  MessageListDTO,
  MessageSummaryDTO,
  NextcloudLoginDTO,
  NextcloudSettings,
  NextcloudStatusDTO,
  SetupStatusDTO,
  UserPrefs,
} from '@postwerk/shared';
import { api } from './client';

export const PAGE_SIZE = 50;

export type ListFilter = 'all' | 'unread' | 'flagged';

export const keys = {
  setup: ['setup'] as const,
  me: ['me'] as const,
  accounts: ['accounts'] as const,
  mailboxes: (accountId: string) => ['mailboxes', accountId] as const,
  messages: (accountId: string, mailboxId?: string, filter?: ListFilter, q?: string) =>
    ['messages', accountId, mailboxId, filter, q].filter((x) => x !== undefined),
  message: (accountId: string, messageId: string) => ['message', accountId, messageId] as const,
  nextcloud: ['nextcloud'] as const,
};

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

export function useMailboxes(accountId: string | undefined) {
  return useQuery({
    queryKey: keys.mailboxes(accountId ?? ''),
    queryFn: () => api.get<MailboxDTO[]>(`${acc(accountId!)}/mailboxes`),
    enabled: !!accountId,
    staleTime: 30_000,
    refetchInterval: 5 * 60_000,
    retry: 1,
  });
}

export function useMessages(accountId?: string, mailboxId?: string, filter: ListFilter = 'all', q = '') {
  return useInfiniteQuery({
    queryKey: keys.messages(accountId ?? '', mailboxId ?? '', filter, q),
    enabled: !!accountId && !!mailboxId,
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ mailbox: mailboxId!, offset: String(pageParam), limit: String(PAGE_SIZE) });
      if (q) params.set('q', q);
      if (filter === 'unread') params.set('unread', '1');
      if (filter === 'flagged') params.set('flagged', '1');
      return api.get<MessageListDTO>(`${acc(accountId!)}/messages?${params}`, { signal });
    },
    getNextPageParam: (last) => (last.hasMore ? last.offset + last.items.length : undefined),
    staleTime: 15_000,
    retry: 1,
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

/* ------------------------- Cache-Helfer (optimistisch) ------------------------- */

type ListData = InfiniteData<MessageListDTO, number>;

export function patchMessagesInCache(qc: QueryClient, accountId: string, ids: string[], patch: Partial<MessageSummaryDTO>) {
  const set = new Set(ids);
  qc.setQueriesData<ListData>({ queryKey: ['messages', accountId] }, (data) =>
    data
      ? {
          ...data,
          pages: data.pages.map((p) => ({
            ...p,
            items: p.items.map((m) => (set.has(m.id) ? { ...m, ...patch } : m)),
          })),
        }
      : data,
  );
  for (const id of ids) {
    qc.setQueriesData<MessageDTO>({ queryKey: ['message', accountId, id] }, (m) => (m ? { ...m, ...patch } : m));
  }
}

export function removeMessagesFromCache(qc: QueryClient, accountId: string, ids: string[]) {
  const set = new Set(ids);
  qc.setQueriesData<ListData>({ queryKey: ['messages', accountId] }, (data) =>
    data
      ? {
          ...data,
          pages: data.pages.map((p) => ({
            ...p,
            total: Math.max(0, p.total - p.items.filter((m) => set.has(m.id)).length),
            items: p.items.filter((m) => !set.has(m.id)),
          })),
        }
      : data,
  );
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
      void qc.invalidateQueries({ queryKey: ['messages', v.accountId] });
    },
  });
}

export function useMoveMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { accountId: string; ids: string[]; targetMailboxId: string }) =>
      api.post(`${acc(v.accountId)}/messages/move`, { ids: v.ids, targetMailboxId: v.targetMailboxId }),
    onMutate: (v) => removeMessagesFromCache(qc, v.accountId, v.ids),
    onSettled: (_d, _e, v) => {
      void qc.invalidateQueries({ queryKey: ['messages', v.accountId] });
      void qc.invalidateQueries({ queryKey: keys.mailboxes(v.accountId) });
    },
  });
}

export function useDeleteMutation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { accountId: string; ids: string[]; permanent?: boolean }) =>
      api.post(`${acc(v.accountId)}/messages/delete`, { ids: v.ids, permanent: v.permanent }),
    onMutate: (v) => removeMessagesFromCache(qc, v.accountId, v.ids),
    onSettled: (_d, _e, v) => {
      void qc.invalidateQueries({ queryKey: ['messages', v.accountId] });
      void qc.invalidateQueries({ queryKey: keys.mailboxes(v.accountId) });
    },
  });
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

/* ------------------------------ Nextcloud ------------------------------ */

/** Verbindungsstatus, Einstellungen und Größenlimits für Anhänge */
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
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.nextcloud }),
  });
}
