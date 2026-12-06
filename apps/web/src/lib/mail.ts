import { useCallback, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { MailboxDTO, MessageDTO, MessageSummaryDTO } from '@postwerk/shared';
import { api, decodeSeg, encodeSeg } from '../api/client';
import {
  accountUrl,
  keys,
  useDeleteMutation,
  useFlagMutation,
  useMailboxes,
  useMoveMutation,
  useAccounts,
  type ListFilter,
} from '../api/hooks';
import { toast, useUi, type ComposeMode } from '../store/ui';
import type { InfiniteData } from '@tanstack/react-query';
import type { MessageListDTO } from '@postwerk/shared';

/** Aktuelle Auswahl aus der URL: /mail/:accountId/:mailbox/:messageId */
export function useMailRoute() {
  const params = useParams();
  const navigate = useNavigate();
  const accountId = params.accountId;
  const mailboxId = params.mailbox ? decodeSeg(params.mailbox) : undefined;
  const messageId = params.messageId ? decodeURIComponent(params.messageId) : undefined;

  const go = useCallback(
    (acc?: string, mbox?: string, msg?: string, opts?: { replace?: boolean }) => {
      let url = '/mail';
      if (acc) url += `/${encodeURIComponent(acc)}`;
      if (acc && mbox) url += `/${encodeSeg(mbox)}`;
      if (acc && mbox && msg) url += `/${encodeURIComponent(msg)}`;
      navigate(url, { replace: opts?.replace });
    },
    [navigate],
  );

  return { accountId, mailboxId, messageId, go };
}

export function roleMailbox(list: MailboxDTO[] | undefined, role: MailboxDTO['role']) {
  return list?.find((m) => m.role === role);
}

/** Findet eine Nachricht in den Listen-Caches */
export function findSummary(qc: ReturnType<typeof useQueryClient>, accountId: string, id: string): MessageSummaryDTO | undefined {
  const all = qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: ['messages', accountId] });
  for (const [, data] of all) {
    for (const p of data?.pages ?? []) {
      const m = p.items.find((x) => x.id === id);
      if (m) return m;
    }
  }
  return undefined;
}

/** Alle Befehle rund um Nachrichten – genutzt von Ribbon, Liste, Lesebereich, Tastatur */
export function useMailActions() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { accountId, mailboxId, messageId, go } = useMailRoute();
  const { data: mailboxes } = useMailboxes(accountId);
  const { data: accounts } = useAccounts();
  const account = accounts?.find((a) => a.id === accountId);
  const flag = useFlagMutation();
  const move = useMoveMutation();
  const del = useDeleteMutation();

  const selected = useUi((s) => s.selected);
  const targetIds = useMemo(
    () => (selected.size ? [...selected] : messageId ? [messageId] : []),
    [selected, messageId],
  );
  const current = mailboxes?.find((m) => m.id === mailboxId);
  const trash = roleMailbox(mailboxes, 'trash');
  const archive = roleMailbox(mailboxes, 'archive');
  const junk = roleMailbox(mailboxes, 'junk');
  /** Schreibrechte: Team-Postfach mit Lesezugriff bzw. schreibgeschützter Server-Ordner */
  const canWrite = account?.access !== 'read' && !current?.readOnly;
  /** Gelesen-Status ändern ist auch mit Lesezugriff erlaubt (nicht aber in schreibgeschützten Ordnern) */
  const canSeen = !current?.readOnly;

  /** Nach dem Entfernen: nächste Nachricht öffnen (wie in Desktop-Clients) */
  const advance = useCallback(
    (removed: string[]) => {
      useUi.getState().clearSelection();
      if (!messageId || !removed.includes(messageId) || !accountId || !mailboxId) return;
      const ids = useUi.getState().visibleIds;
      const idx = ids.indexOf(messageId);
      const rest = ids.filter((id) => !removed.includes(id));
      const next = rest[Math.min(idx, rest.length - 1)];
      go(accountId, mailboxId, next, { replace: true });
    },
    [messageId, accountId, mailboxId, go],
  );

  const summaries = () => targetIds.map((id) => (accountId ? findSummary(qc, accountId, id) : undefined));

  const actions = {
    targetIds,
    hasTarget: targetIds.length > 0,
    canArchive: canWrite && !!archive && current?.role !== 'archive',
    canJunk: canWrite && !!junk && current?.role !== 'junk',
    canWrite,
    canSeen,
    account,
    currentMailbox: current,

    remove: (permanent = false, ids: string[] = targetIds) => {
      if (!accountId || !ids.length || !canWrite) return;
      del.mutate(
        { accountId, ids, permanent: permanent || current?.role === 'trash' || !trash },
        { onError: (e) => toast((e as Error).message, { kind: 'error' }) },
      );
      advance(ids);
      toast(t('toast.deleted', { count: ids.length }));
    },

    moveTo: (target: string, ids: string[] = targetIds) => {
      if (!accountId || !ids.length || target === mailboxId || !canWrite) return;
      move.mutate(
        { accountId, ids, targetMailboxId: target },
        { onError: (e) => toast((e as Error).message, { kind: 'error' }) },
      );
      advance(ids);
      toast(t('toast.moved', { count: ids.length }));
    },

    archive: (ids?: string[]) => archive && actions.moveTo(archive.id, ids),
    junk: (ids?: string[]) => junk && actions.moveTo(junk.id, ids),

    setSeen: (seen: boolean, ids = targetIds) => {
      if (!accountId || !ids.length || !canSeen) return;
      flag.mutate({ accountId, ids, seen, mailboxId });
    },

    toggleSeen: () => {
      const s = summaries();
      const allSeen = s.every((m) => m?.seen);
      actions.setSeen(!allSeen);
    },

    toggleFlag: () => {
      if (!accountId || !targetIds.length || !canWrite) return;
      const s = summaries();
      const allFlagged = s.length > 0 && s.every((m) => m?.flagged);
      flag.mutate({ accountId, ids: targetIds, flagged: !allFlagged, mailboxId });
    },

    markAllRead: async (accId: string, mbox: string) => {
      // alle ungelesenen IDs ermitteln (max. 1000)
      const params = new URLSearchParams({ mailbox: mbox, unread: '1', limit: '200', offset: '0' });
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        params.set('offset', String(i * 200));
        const res = await api.get<MessageListDTO>(`${accountUrl(accId)}/messages?${params}`);
        ids.push(...res.items.map((m) => m.id));
        if (!res.hasMore) break;
      }
      if (ids.length) flag.mutate({ accountId: accId, ids, seen: true, mailboxId: mbox });
    },

    compose: async (mode: ComposeMode, msg?: MessageDTO) => {
      const ui = useUi.getState();
      if (mode === 'new') {
        ui.openCompose({ mode, accountId: accountId ?? '' });
        return;
      }
      let source = msg;
      if (!source && accountId && messageId) {
        source =
          qc.getQueryData<MessageDTO>([...keys.message(accountId, messageId), false]) ??
          qc.getQueryData<MessageDTO>([...keys.message(accountId, messageId), true]) ??
          (await qc.fetchQuery({
            queryKey: [...keys.message(accountId, messageId), false],
            queryFn: () => api.get<MessageDTO>(`${accountUrl(accountId)}/messages/${encodeURIComponent(messageId)}`),
          }));
      }
      if (!source || !accountId) return;
      ui.openCompose({ mode, accountId, source });
    },

    refresh: () => {
      if (!accountId) return;
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
      void qc.invalidateQueries({ queryKey: ['messages', accountId] });
    },

    open: (id: string) => accountId && mailboxId && go(accountId, mailboxId, id),

    step: (dir: 1 | -1) => {
      const ids = useUi.getState().visibleIds;
      if (!ids.length || !accountId || !mailboxId) return;
      const idx = messageId ? ids.indexOf(messageId) : -1;
      const next = ids[Math.max(0, Math.min(ids.length - 1, idx + dir))];
      if (next) {
        useUi.getState().clearSelection();
        go(accountId, mailboxId, next);
      }
    },
  };
  return actions;
}

export type MailActions = ReturnType<typeof useMailActions>;
export type { ListFilter };
