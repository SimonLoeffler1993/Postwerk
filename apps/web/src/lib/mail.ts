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
  SEARCH_KEY,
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
 * Schlüssel einer Nachricht in Listen über mehrere Ordner („Alle Posteingänge“, ordnerübergreifende Suche).
 * Nachrichten-IDs sind nur je Postfach eindeutig; weder sie noch Account-IDs enthalten ein ':'.
 */
export const msgKey = (accountId: string, id: string) => `${accountId}:${id}`;
const isFullKey = (key: string) => key.includes(':');
export function splitKey(key: string): { accountId: string; id: string } {
  const i = key.indexOf(':');
  return { accountId: key.slice(0, i), id: key.slice(i + 1) };
}

/**
 * Aktuelle Auswahl aus der URL: /mail/:accountId/:mailbox/:messageId
 * bzw. /mail/all/inbox/:key für „Alle Posteingänge“.
 *
 * listAccountId/listMailboxId sind der links gewählte Ordner (nicht in „Alle Posteingänge“),
 * accountId/messageId gehören zur geöffneten Nachricht. Beides unterscheidet sich, wenn die
 * Nachricht als Schlüssel accountId:id geöffnet ist (gemeinsame Liste, ordnerübergreifende Suche).
 * mailboxId ist der Ordner der Nachricht – bei Suchtreffern unbekannt, siehe folderOf in useMailActions.
 */
export function useMailRoute() {
  const params = useParams();
  const navigate = useNavigate();
  const unified = params.accountId === ALL_ACCOUNTS;
  const rawMessage = params.messageId ? decodeURIComponent(params.messageId) : undefined;
  const opened = rawMessage && isFullKey(rawMessage) ? splitKey(rawMessage) : undefined;
  const listAccountId = unified ? undefined : params.accountId;
  const listMailboxId = !unified && params.mailbox ? decodeSeg(params.mailbox) : undefined;
  const accountId = opened?.accountId ?? listAccountId;
  const messageId = opened?.id ?? (unified ? undefined : rawMessage);
  const { data: openedMailboxes } = useMailboxes(unified ? accountId : undefined);
  const mailboxId = unified ? roleMailbox(openedMailboxes, 'inbox')?.id : opened ? undefined : listMailboxId;
  /** identifiziert die angezeigte Liste (ändert sich nicht beim Öffnen einer Nachricht) */
  const listKey = `${params.accountId ?? ''}/${params.mailbox ?? ''}`;

  const go = useCallback(
    (acc?: string, mbox?: string, msg?: string, opts?: { replace?: boolean }) => navigate(mailUrl(acc, mbox, msg), { replace: opts?.replace }),
    [navigate],
  );

  const listAccount = params.accountId;
  const listMailbox = unified ? UNIFIED_INBOX : listMailboxId;
  /** Nachricht der aktuellen Liste öffnen (key = ID bzw. Schlüssel in der gemeinsamen Liste) */
  const openKey = useCallback(
    (key?: string, opts?: { replace?: boolean }) => listAccount && listMailbox && go(listAccount, listMailbox, key, opts),
    [go, listAccount, listMailbox],
  );
  const goList = useCallback(() => openKey(undefined), [openKey]);
  /** URL einer Nachricht der aktuellen Liste (z. B. für ein eigenes Fenster) */
  const urlFor = useCallback((key: string) => mailUrl(listAccount, listMailbox, key), [listAccount, listMailbox]);

  return { unified, listAccountId, listMailboxId, accountId, mailboxId, messageId, messageKey: rawMessage, listKey, go, openKey, goList, urlFor };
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

/** Findet eine Nachricht in den Listen-Caches (auch in der gemeinsamen Liste und den Suchergebnissen) */
export function findSummary(qc: ReturnType<typeof useQueryClient>, accountId: string, id: string): MessageSummaryDTO | undefined {
  const lists = [
    ...qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: ['messages', accountId] }),
    ...qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: ['messages', ALL_ACCOUNTS] }),
    ...qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey: SEARCH_KEY }),
  ];
  for (const [, data] of lists) {
    for (const p of data?.pages ?? []) {
      const m = p.items.find((x) => x.id === id && (!x.accountId || x.accountId === accountId));
      if (m) return m;
    }
  }
  return undefined;
}

/** Geladene Nachricht aus dem Cache (z. B. im eigenen Fenster, wo keine Liste geladen ist) */
function openedMessage(qc: ReturnType<typeof useQueryClient>, accountId: string, id: string): MessageDTO | undefined {
  return qc.getQueriesData<MessageDTO>({ queryKey: keys.message(accountId, id) }).find(([, m]) => m)?.[1];
}

/** Alle Befehle rund um Nachrichten – genutzt von Ribbon, Liste, Lesebereich, Tastatur */
export function useMailActions() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { unified, listAccountId, listMailboxId, accountId, messageId, messageKey, openKey } = useMailRoute();
  const { data: mailboxes } = useMailboxes(accountId);
  const { data: accounts } = useAccounts();
  const account = accounts?.find((a) => a.id === accountId);
  const flag = useFlagMutation();
  const move = useMoveMutation();
  const del = useDeleteMutation();

  const selected = useUi((s) => s.selected);
  /** Auswahl als Listenschlüssel (über mehrere Ordner accountId:id, sonst die ID) */
  const targetIds = useMemo(
    () => (selected.size ? [...selected] : messageKey ? [messageKey] : []),
    [selected, messageKey],
  );

  /** Ordner eines Postfachs aus dem Cache (in der gemeinsamen Ansicht nicht unbedingt das geöffnete) */
  const mailboxesOf = (acc: string) => (acc === accountId && mailboxes ? mailboxes : qc.getQueryData<MailboxDTO[]>(keys.mailboxes(acc)));
  /** Listenschlüssel → Postfach und echte Nachrichten-ID */
  const resolve = (key: string) => (isFullKey(key) ? splitKey(key) : { accountId: listAccountId ?? '', id: key });
  const listFolder = listAccountId ? mailboxesOf(listAccountId)?.find((m) => m.id === listMailboxId) : undefined;
  /** Ordner der Nachrichten aus Listen über mehrere Ordner (erst bei Bedarf aufgebaut) */
  let folderIndex: Map<string, string> | undefined;
  const indexedFolder = (key: string) => {
    if (!folderIndex) {
      folderIndex = new Map();
      for (const queryKey of [['messages', ALL_ACCOUNTS], SEARCH_KEY]) {
        for (const [, data] of qc.getQueriesData<InfiniteData<MessageListDTO>>({ queryKey })) {
          for (const p of data?.pages ?? []) for (const m of p.items) if (m.accountId) folderIndex.set(msgKey(m.accountId, m.id), m.mailboxId);
        }
      }
    }
    return folderIndex.get(key);
  };
  /** Ordner, in dem eine Nachricht gerade liegt */
  const folderOf = (key: string): MailboxDTO | undefined => {
    if (!isFullKey(key)) return listFolder;
    const { accountId: acc, id } = splitKey(key);
    const mailbox = indexedFolder(key) ?? openedMessage(qc, acc, id)?.mailboxId;
    const boxes = mailboxesOf(acc);
    return mailbox ? boxes?.find((m) => m.id === mailbox) : unified ? roleMailbox(boxes, 'inbox') : undefined;
  };
  const accountOf = (acc: string): AccountDTO | undefined => accounts?.find((a) => a.id === acc);
  /** Gelesen-Status ändern ist auch mit Lesezugriff erlaubt (nicht aber in schreibgeschützten Ordnern) */
  const seenable = (key: string) => !!resolve(key).accountId && !folderOf(key)?.readOnly;
  /** Schreibrechte: Team-Postfach mit Lesezugriff bzw. schreibgeschützter Server-Ordner */
  const writable = (key: string) => seenable(key) && accountOf(resolve(key).accountId)?.access !== 'read';

  /** Schlüssel nach Postfach gruppieren → echte Nachrichten-IDs */
  const groupIds = (ids: string[]) => {
    const groups = new Map<string, string[]>();
    for (const key of ids) {
      const { accountId: acc, id } = resolve(key);
      if (!acc) continue;
      groups.set(acc, [...(groups.get(acc) ?? []), id]);
    }
    return groups;
  };
  /** Wie groupIds, zusätzlich nach Ordner getrennt */
  const groupByFolder = (ids: string[]) => {
    const groups = new Map<string, { accountId: string; folder?: MailboxDTO; ids: string[] }>();
    for (const key of ids) {
      const { accountId: acc, id } = resolve(key);
      if (!acc) continue;
      const folder = folderOf(key);
      const k = JSON.stringify([acc, folder?.id]);
      const g = groups.get(k) ?? { accountId: acc, folder, ids: [] };
      g.ids.push(id);
      groups.set(k, g);
    }
    return [...groups.values()];
  };

  const targets = groupByFolder(targetIds);
  const involved = targets.length ? [...new Set(targets.map((g) => g.accountId))] : listAccountId ? [listAccountId] : [];
  const folders = targets.length ? targets.map((g) => g.folder) : [listFolder];
  const canSeen = involved.length > 0 && folders.every((f) => !f?.readOnly);
  const canWrite = canSeen && involved.every((acc) => accountOf(acc)?.access !== 'read');
  const canRole = (role: 'archive' | 'junk') =>
    canWrite && involved.every((acc) => !!roleMailbox(mailboxesOf(acc), role)) && folders.every((f) => f?.role !== role);
  /** Verschieben in einen bestimmten Ordner geht nur innerhalb eines Postfachs */
  const moveAccountId = involved.length === 1 ? involved[0] : undefined;
  /** gemeinsamer Ordner der Auswahl (undefined, wenn sie aus mehreren Ordnern stammt) */
  const current = folders.length === 1 ? folders[0] : undefined;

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
    if (!ids.every(writable)) return readOnly();
    // je Postfach ein Aufruf; Nachrichten, die schon im Ziel liegen, bleiben
    const moving = ids.filter((key) => {
      const to = target(resolve(key).accountId);
      return !!to && to !== folderOf(key)?.id;
    });
    if (!moving.length) return;
    for (const [acc, accIds] of groupIds(moving)) {
      // mutateAsync: Callbacks von mutate() laufen nur für den letzten Aufruf, frühere Fehler gingen verloren
      move.mutateAsync({ accountId: acc, ids: accIds, targetMailboxId: target(acc)! }).catch(onError);
    }
    advance(moving);
    toast(t('toast.moved', { count: moving.length }));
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
    folderOf,
    groupByFolder,
    /** Rechte für eine einzelne Nachricht der Liste */
    can: (key: string, need: 'write' | 'seen') => (need === 'write' ? writable(key) : seenable(key)),

    remove: (permanent = false, ids: string[] = targetIds) => {
      const g = groupByFolder(ids);
      if (!g.length) return;
      if (!ids.every(writable)) return readOnly();
      // je Postfach höchstens zwei Aufrufe: in den Papierkorb bzw. endgültig
      const batches = new Map<string, { accountId: string; ids: string[]; permanent: boolean }>();
      for (const { accountId: acc, folder, ids: part } of g) {
        const boxes = mailboxesOf(acc);
        // Ordner noch nicht geladen: nie endgültig löschen, der Server kennt den Papierkorb
        const forever = permanent || folder?.role === 'trash' || (!!boxes && !roleMailbox(boxes, 'trash'));
        const k = `${acc}:${forever}`;
        const batch = batches.get(k) ?? { accountId: acc, ids: [], permanent: forever };
        batch.ids.push(...part);
        batches.set(k, batch);
      }
      for (const batch of batches.values()) del.mutateAsync(batch).catch(onError);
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
      if (!ids.every(seenable)) return readOnly();
      for (const g of groupByFolder(ids)) flag.mutate({ accountId: g.accountId, ids: g.ids, seen, mailboxId: g.folder?.id }, { onError });
    },

    setFlag: (flagged: boolean, ids: string[] = targetIds) => {
      if (!ids.every(writable)) return readOnly();
      for (const [acc, accIds] of groupIds(ids)) flag.mutate({ accountId: acc, ids: accIds, flagged }, { onError });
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
      if (ids.length) flag.mutate({ accountId: accId, ids, seen: true, mailboxId: mbox }, { onError });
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
      void qc.invalidateQueries({ queryKey: SEARCH_KEY });
      if (unified) {
        void qc.invalidateQueries({ queryKey: ['mailboxes'] });
        void qc.invalidateQueries({ queryKey: ['messages', ALL_ACCOUNTS] });
        return;
      }
      if (!listAccountId) return;
      void qc.invalidateQueries({ queryKey: keys.mailboxes(listAccountId) });
      invalidateMessages(qc, listAccountId);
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
