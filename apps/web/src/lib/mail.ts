import { useCallback, useMemo } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { AccountDTO, MailboxDTO, MessageDTO, MessageSummaryDTO } from '@postwerk/shared';
import { ALL_ACCOUNTS, UNIFIED_INBOX } from '@postwerk/shared';
import { api, decodeSeg, encodeSeg } from '../api/client';
import {
  accountUrl,
  invalidateMessages,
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

/**
 * Schlüssel einer Nachricht in der gemeinsamen Liste „Alle Posteingänge“.
 * Nachrichten-IDs sind nur je Postfach eindeutig; Account-IDs enthalten kein ':'.
 */
export const msgKey = (accountId: string, id: string) => `${accountId}:${id}`;
export function splitKey(key: string): { accountId: string; id: string } {
  const i = key.indexOf(':');
  return { accountId: key.slice(0, i), id: key.slice(i + 1) };
}

/**
 * Aktuelle Auswahl aus der URL: /mail/:accountId/:mailbox/:messageId
 * bzw. /mail/all/inbox/:key für „Alle Posteingänge“. Dort beziehen sich
 * accountId/mailboxId/messageId auf die geöffnete Nachricht (Posteingang ihres Postfachs).
 */
export function useMailRoute() {
  const params = useParams();
  const navigate = useNavigate();
  const unified = params.accountId === ALL_ACCOUNTS;
  const rawMessage = params.messageId ? decodeURIComponent(params.messageId) : undefined;
  const opened = unified && rawMessage?.includes(':') ? splitKey(rawMessage) : undefined;
  const accountId = unified ? opened?.accountId : params.accountId;
  const messageId = unified ? opened?.id : rawMessage;
  const { data: openedMailboxes } = useMailboxes(unified ? accountId : undefined);
  const mailboxId = unified ? roleMailbox(openedMailboxes, 'inbox')?.id : params.mailbox ? decodeSeg(params.mailbox) : undefined;
  /** identifiziert die angezeigte Liste (ändert sich nicht beim Öffnen einer Nachricht) */
  const listKey = `${params.accountId ?? ''}/${params.mailbox ?? ''}`;

  const go = useCallback(
    (acc?: string, mbox?: string, msg?: string, opts?: { replace?: boolean }) => navigate(mailUrl(acc, mbox, msg), { replace: opts?.replace }),
    [navigate],
  );

  const listAccount = params.accountId;
  const listMailbox = unified ? UNIFIED_INBOX : mailboxId;
  /** Nachricht der aktuellen Liste öffnen (key = ID bzw. Schlüssel in der gemeinsamen Liste) */
  const openKey = useCallback(
    (key?: string, opts?: { replace?: boolean }) => listAccount && listMailbox && go(listAccount, listMailbox, key, opts),
    [go, listAccount, listMailbox],
  );
  const goList = useCallback(() => openKey(undefined), [openKey]);
  /** URL einer Nachricht der aktuellen Liste (z. B. für ein eigenes Fenster) */
  const urlFor = useCallback((key: string) => mailUrl(listAccount, listMailbox, key), [listAccount, listMailbox]);

  return { unified, accountId, mailboxId, messageId, messageKey: rawMessage, listKey, go, openKey, goList, urlFor };
}

function mailUrl(acc?: string, mbox?: string, msg?: string) {
  let url = '/mail';
  if (acc) url += `/${encodeURIComponent(acc)}`;
  if (acc && mbox) url += `/${encodeSeg(mbox)}`;
  if (acc && mbox && msg) url += `/${encodeURIComponent(msg)}`;
  return url;
}

/** Fenstername eines Nachrichtenfensters – bleibt über Navigationen im Popup erhalten */
const WINDOW_PREFIX = 'pw-msg:';

/** Öffnet eine Nachricht in einem eigenen Fenster (dieselbe Nachricht → dasselbe Fenster) */
export function openMessageWindow(url: string, key: string) {
  const w = window.open(url, WINDOW_PREFIX + key, 'width=900,height=750');
  w?.focus();
}

/** Läuft die App gerade in einem Nachrichtenfenster? */
export function isMessageWindow() {
  return window.name.startsWith(WINDOW_PREFIX);
}

export function roleMailbox(list: MailboxDTO[] | undefined, role: MailboxDTO['role']) {
  return list?.find((m) => m.role === role);
}

/** Findet eine Nachricht in den Listen-Caches (auch in der gemeinsamen Liste) */
export function findSummary(qc: ReturnType<typeof useQueryClient>, accountId: string, id: string): MessageSummaryDTO | undefined {
  const lists = [
    ...qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: ['messages', accountId] }),
    ...qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: ['messages', ALL_ACCOUNTS] }),
  ];
  for (const [, data] of lists) {
    for (const p of data?.pages ?? []) {
      const m = p.items.find((x) => x.id === id && (!x.accountId || x.accountId === accountId));
      if (m) return m;
    }
  }
  return undefined;
}

/** Alle Befehle rund um Nachrichten – genutzt von Ribbon, Liste, Lesebereich, Tastatur */
export function useMailActions() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { unified, accountId, mailboxId, messageId, messageKey, openKey } = useMailRoute();
  const { data: mailboxes } = useMailboxes(accountId);
  const { data: accounts } = useAccounts();
  const account = accounts?.find((a) => a.id === accountId);
  const flag = useFlagMutation();
  const move = useMoveMutation();
  const del = useDeleteMutation();

  const selected = useUi((s) => s.selected);
  /** Auswahl als Listenschlüssel (in der gemeinsamen Liste accountId:id, sonst die ID) */
  const targetIds = useMemo(
    () => (selected.size ? [...selected] : messageKey ? [messageKey] : []),
    [selected, messageKey],
  );

  /** Ordner eines Postfachs aus dem Cache (in der gemeinsamen Ansicht nicht unbedingt das geöffnete) */
  const mailboxesOf = (acc: string) => (acc === accountId && mailboxes ? mailboxes : qc.getQueryData<MailboxDTO[]>(keys.mailboxes(acc)));
  /** Ordner, in dem die Nachrichten eines Postfachs gerade liegen */
  const currentOf = (acc: string) =>
    unified ? roleMailbox(mailboxesOf(acc), 'inbox') : acc === accountId ? mailboxes?.find((m) => m.id === mailboxId) : undefined;
  const accountOf = (acc: string): AccountDTO | undefined => accounts?.find((a) => a.id === acc);
  /** Schreibrechte: Team-Postfach mit Lesezugriff bzw. schreibgeschützter Server-Ordner */
  const writable = (acc: string) => accountOf(acc)?.access !== 'read' && !currentOf(acc)?.readOnly;
  /** Gelesen-Status ändern ist auch mit Lesezugriff erlaubt (nicht aber in schreibgeschützten Ordnern) */
  const seenable = (acc: string) => !currentOf(acc)?.readOnly;

  /** Schlüssel nach Postfach gruppieren → echte Nachrichten-IDs */
  const groupIds = (ids: string[]) => {
    const groups = new Map<string, string[]>();
    for (const key of ids) {
      const { accountId: acc, id } = unified ? splitKey(key) : { accountId: accountId ?? '', id: key };
      if (!acc) continue;
      groups.set(acc, [...(groups.get(acc) ?? []), id]);
    }
    return groups;
  };

  const groups = groupIds(targetIds);
  const involved = groups.size ? [...groups.keys()] : accountId && !unified ? [accountId] : [];
  const canWrite = involved.length > 0 && involved.every(writable);
  const canSeen = involved.length > 0 && involved.every(seenable);
  const canRole = (role: 'archive' | 'junk') =>
    canWrite && involved.every((acc) => !!roleMailbox(mailboxesOf(acc), role) && currentOf(acc)?.role !== role);
  /** Verschieben in einen bestimmten Ordner geht nur innerhalb eines Postfachs */
  const moveAccountId = involved.length === 1 ? involved[0] : undefined;
  const current = moveAccountId ? currentOf(moveAccountId) : unified ? undefined : mailboxes?.find((m) => m.id === mailboxId);

  /** Nach dem Entfernen: nächste Nachricht öffnen (wie in Desktop-Clients) */
  const advance = useCallback(
    (removed: string[]) => {
      useUi.getState().clearSelection();
      if (!messageKey || !removed.includes(messageKey)) return;
      const ids = useUi.getState().visibleIds;
      const idx = ids.indexOf(messageKey);
      const rest = ids.filter((id) => !removed.includes(id));
      const next = rest[Math.min(idx, rest.length - 1)];
      openKey(next, { replace: true });
    },
    [messageKey, openKey],
  );

  const summaries = () => [...groupIds(targetIds)].flatMap(([acc, ids]) => ids.map((id) => findSummary(qc, acc, id)));
  const onError = (e: unknown) => toast((e as Error).message, { kind: 'error' });
  const readOnly = () => toast(t('share.readOnly'), { kind: 'error' });

  const moveGroups = (ids: string[], target: (acc: string) => string | undefined) => {
    const g = groupIds(ids);
    if (![...g.keys()].every(writable)) return readOnly();
    let count = 0;
    for (const [acc, accIds] of g) {
      const to = target(acc);
      if (!to || to === currentOf(acc)?.id) continue;
      move.mutate({ accountId: acc, ids: accIds, targetMailboxId: to }, { onError });
      count += accIds.length;
    }
    if (!count) return;
    advance(ids);
    toast(t('toast.moved', { count }));
  };

  const actions = {
    targetIds,
    hasTarget: targetIds.length > 0,
    canArchive: canRole('archive'),
    canJunk: canRole('junk'),
    canWrite,
    canSeen,
    /** Ziel-Postfach für „Verschieben nach…“ (nur wenn alle Nachrichten aus einem Postfach stammen) */
    moveAccountId,
    moveAccount: moveAccountId ? accountOf(moveAccountId) : undefined,
    canMove: canWrite && !!moveAccountId,
    account,
    currentMailbox: current,
    groupIds,
    currentOf,
    /** Rechte für eine einzelne Nachricht der Liste */
    can: (key: string, need: 'write' | 'seen') => {
      const acc = unified ? splitKey(key).accountId : accountId;
      return !!acc && (need === 'write' ? writable(acc) : seenable(acc));
    },

    remove: (permanent = false, ids: string[] = targetIds) => {
      const g = groupIds(ids);
      if (!g.size) return;
      if (![...g.keys()].every(writable)) return readOnly();
      for (const [acc, accIds] of g) {
        const trash = roleMailbox(mailboxesOf(acc), 'trash');
        del.mutate({ accountId: acc, ids: accIds, permanent: permanent || currentOf(acc)?.role === 'trash' || !trash }, { onError });
      }
      advance(ids);
      toast(t('toast.deleted', { count: ids.length }));
    },

    moveTo: (target: string, ids: string[] = targetIds) => {
      const g = groupIds(ids);
      if (g.size !== 1) return;
      moveGroups(ids, () => target);
    },

    archive: (ids: string[] = targetIds) => moveGroups(ids, (acc) => roleMailbox(mailboxesOf(acc), 'archive')?.id),
    junk: (ids: string[] = targetIds) => moveGroups(ids, (acc) => roleMailbox(mailboxesOf(acc), 'junk')?.id),

    setSeen: (seen: boolean, ids: string[] = targetIds) => {
      const g = groupIds(ids);
      if (![...g.keys()].every(seenable)) return readOnly();
      for (const [acc, accIds] of g) flag.mutate({ accountId: acc, ids: accIds, seen, mailboxId: currentOf(acc)?.id });
    },

    setFlag: (flagged: boolean, ids: string[] = targetIds) => {
      const g = groupIds(ids);
      if (![...g.keys()].every(writable)) return readOnly();
      for (const [acc, accIds] of g) flag.mutate({ accountId: acc, ids: accIds, flagged, mailboxId: currentOf(acc)?.id });
    },

    toggleSeen: () => {
      const s = summaries();
      const allSeen = s.every((m) => m?.seen);
      actions.setSeen(!allSeen);
    },

    toggleFlag: () => {
      if (!targetIds.length) return;
      const s = summaries();
      const allFlagged = s.length > 0 && s.every((m) => m?.flagged);
      actions.setFlag(!allFlagged);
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
      if (unified) {
        void qc.invalidateQueries({ queryKey: ['mailboxes'] });
        void qc.invalidateQueries({ queryKey: ['messages', ALL_ACCOUNTS] });
        return;
      }
      if (!accountId) return;
      void qc.invalidateQueries({ queryKey: keys.mailboxes(accountId) });
      invalidateMessages(qc, accountId);
    },

    open: (key: string) => openKey(key),

    step: (dir: 1 | -1) => {
      const ids = useUi.getState().visibleIds;
      if (!ids.length) return;
      const idx = messageKey ? ids.indexOf(messageKey) : -1;
      const next = ids[Math.max(0, Math.min(ids.length - 1, idx + dir))];
      if (next) {
        useUi.getState().clearSelection();
        openKey(next);
      }
    },
  };
  return actions;
}

export type MailActions = ReturnType<typeof useMailActions>;
export type { ListFilter };
