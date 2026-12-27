import { memo, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ArrowDown,
  ArrowUp,
  Flag,
  Forward,
  Mail,
  MailOpen,
  Paperclip,
  RefreshCw,
  Reply,
  ReplyAll,
  Trash2,
  CornerUpLeft,
  ExternalLink,
  Inbox,
  Folder,
  SearchX,
} from 'lucide-react';
import { MESSAGE_SORT_FIELDS, UNIFIED_MAX, type AccountDTO, type MessageSortField, type MessageSummaryDTO, type UnifiedMessageListDTO } from '@postwerk/shared';
import { useAccounts, useMailboxes, useMailboxMap, useMessages, useSearch, useUnifiedInbox } from '../api/hooks';
import { msgKey, openMessageWindow, useMailActions, useMailRoute } from '../lib/mail';
import { useIsMobile } from '../lib/useIsMobile';
import { displayName, formatListDate, groupMessages, mailboxLabel } from '../lib/format';
import { toast, useUi } from '../store/ui';
import { Avatar, Spinner, useMenu } from './primitives';
import { SearchScopes } from './SearchPanel';
import { DRAG_TYPE, folderMenuItems } from './NavPane';

interface RowProps {
  m: MessageSummaryDTO;
  /** Listenschlüssel (über mehrere Ordner accountId:id) */
  rowKey: string;
  /** Postfach der Nachricht – nur in Listen über mehrere Postfächer */
  account?: AccountDTO;
  /** Ordner der Nachricht – nur in der ordnerübergreifenden Suche */
  folder?: string;
  focused: boolean;
  selected: boolean;
  showTo: boolean;
  onClick: (e: React.MouseEvent, m: MessageSummaryDTO) => void;
  onOpenWindow: (m: MessageSummaryDTO) => void;
  onCheck: (m: MessageSummaryDTO) => void;
  onContext: (e: React.MouseEvent, m: MessageSummaryDTO) => void;
  onDragStart: (e: React.DragEvent, m: MessageSummaryDTO) => void;
  onQuick: (action: 'delete' | 'seen' | 'flag', m: MessageSummaryDTO) => void;
}

const Row = memo(function Row({ m, rowKey, account, folder, focused, selected, showTo, onClick, onOpenWindow, onCheck, onContext, onDragStart, onQuick }: RowProps) {
  const { t } = useTranslation();
  const person = showTo ? m.to[0] : m.from[0];
  const name = showTo ? `${t('reader.to')}: ${m.to.map((a) => displayName(a)).join(', ') || '—'}` : displayName(person);
  return (
    <div
      className={`msg${m.seen ? '' : ' unread'}${selected ? ' selected' : ''}${focused ? ' focused' : ''}`}
      onClick={(e) => onClick(e, m)}
      onDoubleClick={(e) => !e.ctrlKey && !e.metaKey && !e.shiftKey && onOpenWindow(m)}
      onContextMenu={(e) => onContext(e, m)}
      draggable
      onDragStart={(e) => onDragStart(e, m)}
      role="option"
      aria-selected={selected || focused}
      data-id={rowKey}
    >
      {account && <span className="m-acc" style={{ background: account.color }} aria-hidden />}
      <Avatar name={person?.name} email={person?.address} size={34} />
      <label className="m-check" onClick={(e) => e.stopPropagation()}>
        <input type="checkbox" checked={selected} onChange={() => onCheck(m)} aria-label="Auswählen" />
      </label>
      <div className="m-body">
        <div className="m-line">
          <span className="m-from">{name}</span>
          <span className="m-icons">
            {m.answered && <CornerUpLeft size={14} />}
            {m.hasAttachments && <Paperclip size={14} />}
            {m.flagged && <Flag size={14} className="m-flag on" fill="currentColor" />}
          </span>
          <span className="m-date">{formatListDate(m.date)}</span>
        </div>
        <div className="m-line">
          <span className="m-subject">{m.subject || t('common.noSubject')}</span>
          {account && (
            <span className="m-acc-name" title={account.email}>
              {account.name}
            </span>
          )}
          {folder && (
            <span className="m-folder" title={folder}>
              <Folder size={11} /> {folder}
            </span>
          )}
        </div>
        {m.preview && <div className="m-preview">{m.preview}</div>}
      </div>
      <div className="m-hover-actions" onClick={(e) => e.stopPropagation()}>
        <button className="icon-btn" title={t('ribbon.delete')} onClick={() => onQuick('delete', m)}>
          <Trash2 size={15} />
        </button>
        <button className="icon-btn" title={m.seen ? t('ribbon.markUnread') : t('ribbon.markRead')} onClick={() => onQuick('seen', m)}>
          {m.seen ? <Mail size={15} /> : <MailOpen size={15} />}
        </button>
        <button className="icon-btn" title={m.flagged ? t('ribbon.unflag') : t('ribbon.flag')} onClick={() => onQuick('flag', m)}>
          <Flag size={15} />
        </button>
      </div>
    </div>
  );
});

const SORT_LABEL: Record<MessageSortField, string> = {
  date: 'list.sortDate',
  from: 'list.sortFrom',
  subject: 'list.sortSubject',
  size: 'list.sortSize',
};

export function MessageList() {
  const { t } = useTranslation();
  const { unified, listAccountId: accountId, listMailboxId: mailboxId, messageKey, listKey, openKey, urlFor } = useMailRoute();
  const isMobile = useIsMobile();
  const filter = useUi((s) => s.filter);
  const setFilter = useUi((s) => s.setFilter);
  const sort = useUi((s) => s.sort);
  const setSort = useUi((s) => s.setSort);
  const search = useUi((s) => s.search);
  const scope = useUi((s) => s.searchScope);
  const searchTrash = useUi((s) => s.searchTrash);
  const setSearchScope = useUi((s) => s.setSearchScope);
  const setSearchTrash = useUi((s) => s.setSearchTrash);
  /** Suche über mehrere Ordner: Einträge tragen accountId, Schlüssel sind accountId:id */
  const wide = !!search && scope !== 'folder';
  const selected = useUi((s) => s.selected);
  const anchorId = useUi((s) => s.anchorId);
  const setSelected = useUi((s) => s.setSelected);
  const { data: accounts } = useAccounts();
  const { data: mailboxes } = useMailboxes(unified ? undefined : accountId);
  const mailbox = unified ? undefined : mailboxes?.find((m) => m.id === mailboxId);
  const single = useMessages(wide ? undefined : accountId, mailboxId, filter, search, sort);
  const all = useUnifiedInbox(unified && !wide, filter, search, sort);
  const found = useSearch(wide, scope === 'all' ? null : accountId, search, searchTrash, filter, sort);
  const q = (wide ? found : unified ? all : single) as typeof single;
  const pages = q.data?.pages ?? [];
  // Ein Postfach kann auch erst beim Nachladen ausfallen – oben sähe man das nicht, daher auch am Listenende
  const failedIn = (list: typeof pages) => (wide || unified ? [...new Set((list as Partial<UnifiedMessageListDTO>[]).flatMap((p) => p.failed ?? []))] : []);
  const failed = failedIn(pages.slice(0, 1));
  const failedLater = failedIn(pages.slice(1));
  const syncError = unified || wide ? undefined : pages[0]?.syncError;
  /** Suche: mehr Treffer als sich durchblättern lassen */
  const capped = wide && !q.hasNextPage && (pages[0]?.total ?? 0) > UNIFIED_MAX;
  const incomplete = !!search && !!q.data?.pages[0]?.incomplete;
  const folders = useMailboxMap(wide ? (scope === 'all' ? (accounts?.map((a) => a.id) ?? []) : accountId ? [accountId] : []) : []);
  const actions = useMailActions();
  // Ordner für „Verschieben nach…“: Postfach der ausgewählten Nachrichten
  const { data: moveMailboxes } = useMailboxes(actions.moveAccountId);
  const keyOf = (m: MessageSummaryDTO) => ((unified || wide) && m.accountId ? msgKey(m.accountId, m.id) : m.id);
  const messageId = messageKey;
  const menu = useMenu();
  const sentinel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const seen = new Set<string>();
    return (q.data?.pages.flatMap((p) => p.items) ?? []).filter((m) => {
      const k = keyOf(m);
      return seen.has(k) ? false : (seen.add(k), true);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q.data, unified, wide]);
  // Datums-Gruppen nur bei Sortierung nach Datum, sonst eine flache Liste
  const groups = useMemo(() => (sort.field === 'date' ? groupMessages(items) : items.length ? [{ group: '', items }] : []), [items, sort.field]);
  const total = q.data?.pages[0]?.total ?? 0;
  const folderOf = (m: MessageSummaryDTO) => (wide ? folders.get(m.accountId ?? '')?.get(m.mailboxId) : mailbox);
  const showTo = (m: MessageSummaryDTO) => ['sent', 'drafts'].includes(folderOf(m)?.role ?? '');
  const accountById = useMemo(() => new Map(accounts?.map((a) => [a.id, a])), [accounts]);

  useEffect(() => {
    useUi.getState().setVisibleIds(items.map(keyOf));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  // Endlos-Scrollen
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && q.hasNextPage && !q.isFetchingNextPage && !q.isFetchNextPageError) void q.fetchNextPage();
      },
      { root: scroller.current, rootMargin: '400px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [q.hasNextPage, q.isFetchingNextPage, q.isFetchNextPageError, q.fetchNextPage, q]);

  // Fokussierte Nachricht sichtbar halten
  useEffect(() => {
    if (!messageId) return;
    const el = scroller.current?.querySelector(`[data-id="${CSS.escape(messageId)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [messageId]);

  // Scroll-Position bei Ordnerwechsel zurücksetzen
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [listKey, filter, search, scope, searchTrash, sort]);

  const onClick = (e: React.MouseEvent, m: MessageSummaryDTO) => {
    const key = keyOf(m);
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      if (messageId && !next.size) next.add(messageId);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      setSelected(next, key);
      return;
    }
    if (e.shiftKey) {
      const ids = items.map(keyOf);
      const from = ids.indexOf(anchorId ?? messageId ?? key);
      const to = ids.indexOf(key);
      const [a, b] = from < to ? [from, to] : [to, from];
      setSelected(new Set(ids.slice(Math.max(0, a), b + 1)), anchorId ?? messageId ?? key);
      return;
    }
    setSelected(new Set(), key);
    useUi.getState().setMobileView('message');
    openKey(key);
  };

  /** Doppelklick: Nachricht in eigenem Fenster öffnen (nicht auf Mobilgeräten) */
  const onOpenWindow = (m: MessageSummaryDTO) => {
    if (isMobile) return;
    const key = keyOf(m);
    openMessageWindow(urlFor(key), key);
  };

  const onCheck = (m: MessageSummaryDTO) => {
    const key = keyOf(m);
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next, key);
  };

  const onDragStart = (e: React.DragEvent, m: MessageSummaryDTO) => {
    const key = keyOf(m);
    const keys = selected.has(key) ? [...selected] : [key];
    const groups = actions.groupIds(keys);
    // Ziehen in einen Ordner geht nur mit Nachrichten aus einem Postfach
    const [acc, ids] = groups.size === 1 ? [...groups][0] : [];
    if (!acc || !ids || !keys.every((k) => actions.can(k, 'write'))) {
      e.preventDefault();
      return;
    }
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ accountId: acc, mailboxId: actions.groupByFolder(keys).length === 1 ? actions.folderOf(keys[0])?.id : undefined, ids }));
    e.dataTransfer.setData('text/plain', `${ids.length} E-Mail(s)`);
    e.dataTransfer.effectAllowed = 'move';
  };

  const onQuick = (action: 'delete' | 'seen' | 'flag', m: MessageSummaryDTO) => {
    const key = keyOf(m);
    if (!actions.can(key, action === 'seen' ? 'seen' : 'write')) {
      toast(t('share.readOnly'), { kind: 'error' });
      return;
    }
    if (action === 'seen') actions.setSeen(!m.seen, [key]);
    if (action === 'flag') actions.setFlag(!m.flagged, [key]);
    if (action === 'delete') actions.remove(false, [key]);
  };

  const onContext = (e: React.MouseEvent, m: MessageSummaryDTO) => {
    e.preventDefault();
    const key = keyOf(m);
    if (!selected.has(key)) {
      setSelected(new Set([key]), key);
    }
    const multi = selected.has(key) && selected.size > 1;
    const open = () => openKey(key);
    menu.open(e, [
      ...(!multi
        ? ([
            { label: t('ribbon.reply'), icon: <Reply size={16} />, onClick: () => (open(), setTimeout(() => void actions.compose('reply'), 50)) },
            { label: t('ribbon.replyAll'), icon: <ReplyAll size={16} />, onClick: () => (open(), setTimeout(() => void actions.compose('replyAll'), 50)) },
            { label: t('ribbon.forward'), icon: <Forward size={16} />, onClick: () => (open(), setTimeout(() => void actions.compose('forward'), 50)) },
            ...(!isMobile ? [{ label: t('list.openWindow'), icon: <ExternalLink size={16} />, onClick: () => onOpenWindow(m) }] : []),
            'sep',
          ] as const)
        : []),
      { label: t('ribbon.markRead'), icon: <MailOpen size={16} />, onClick: () => actions.setSeen(true), disabled: !actions.canSeen },
      { label: t('ribbon.markUnread'), icon: <Mail size={16} />, onClick: () => actions.setSeen(false), disabled: !actions.canSeen },
      { label: m.flagged ? t('ribbon.unflag') : t('ribbon.flag'), icon: <Flag size={16} />, onClick: actions.toggleFlag, disabled: !actions.canWrite },
      ...(actions.canWrite
        ? ([
            ...(actions.canMove
              ? ([
                  'sep',
                  { header: t('ribbon.moveTo') },
                  ...folderMenuItems(moveMailboxes ?? [], (id) => actions.moveTo(id), actions.currentMailbox?.id, actions.moveAccount),
                ] as const)
              : []),
            'sep',
            { label: t('ribbon.delete'), icon: <Trash2 size={16} />, danger: true, onClick: () => actions.remove() },
          ] as const)
        : []),
    ]);
  };

  if (!unified && (!accountId || !mailboxId)) {
    return (
      <div className="center-fill">
        <Inbox size={40} strokeWidth={1.2} />
        {t('list.noFolder')}
      </div>
    );
  }

  const allSelected = items.length > 0 && selected.size === items.length;

  return (
    <>
      <div className="list-header">
        <input
          type="checkbox"
          className="checkbox"
          style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}
          checked={allSelected}
          onChange={() => setSelected(allSelected ? new Set() : new Set(items.map(keyOf)), null)}
          title={t('list.selectAll')}
          aria-label={t('list.selectAll')}
        />
        <h2>{search ? t('list.searchResults') : unified ? t('nav.allInboxes') : mailbox ? mailboxLabel(mailbox) : ''}</h2>
        {selected.size > 0 && <span className="badge">{t('list.selected', { count: selected.size })}</span>}
        {q.isFetching && !q.isFetchingNextPage && <Spinner />}
        <button className="icon-btn" title={t('ribbon.sync')} onClick={actions.refresh}>
          <RefreshCw size={16} />
        </button>
      </div>
      <div className="list-filters" role="tablist">
        {(['all', 'unread', 'flagged'] as const).map((f) => (
          <button key={f} role="tab" aria-selected={filter === f} className={`list-filter${filter === f ? ' active' : ''}`} onClick={() => setFilter(f)}>
            {t(`list.${f}`)}
          </button>
        ))}
        <span style={{ flex: 1 }} />
        {total > 0 && <span className="muted" style={{ fontSize: 12, paddingRight: 6 }}>{total}</span>}
        <button
          className="list-sort"
          title={t('list.sortBy', { field: t(SORT_LABEL[sort.field]), dir: t(sort.dir === 'asc' ? 'list.sortAsc' : 'list.sortDesc') })}
          aria-haspopup="menu"
          onClick={(e) =>
            menu.open(e.currentTarget, [
              { header: t('list.sort') },
              ...MESSAGE_SORT_FIELDS.map((field) => ({
                label: t(SORT_LABEL[field]),
                checked: sort.field === field,
                // neues Feld: Datum/Größe absteigend, Text aufsteigend
                onClick: () => setSort({ field, dir: field === sort.field ? sort.dir : field === 'date' || field === 'size' ? 'desc' : 'asc' }),
              })),
              'sep',
              { label: t('list.sortAsc'), checked: sort.dir === 'asc', onClick: () => setSort({ ...sort, dir: 'asc' }) },
              { label: t('list.sortDesc'), checked: sort.dir === 'desc', onClick: () => setSort({ ...sort, dir: 'desc' }) },
            ])
          }
        >
          {t(SORT_LABEL[sort.field])}
          {sort.dir === 'asc' ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
        </button>
      </div>
      {search && <SearchScopes />}
      <div ref={scroller} className={`list-scroll${selected.size > 0 ? ' multiselect' : ''}`} role="listbox" aria-multiselectable>
        {q.isLoading && (
          <div className="center-fill">
            <Spinner large />
          </div>
        )}
        {failed.length > 0 && (
          <div style={{ padding: '8px 12px 0' }}>
            <div className="alert">
              {t('nav.unifiedFailed', { names: failed.map((id) => accountById.get(id)?.name ?? id).join(', ') })}
            </div>
          </div>
        )}
        {incomplete && !q.error && (
          <div style={{ padding: '8px 12px 0' }}>
            <div className="alert info">{t('search.incomplete')}</div>
          </div>
        )}
        {syncError && !q.error && (
          <div style={{ padding: '8px 12px 0' }}>
            <div className="alert">{syncError}</div>
          </div>
        )}
        {q.error && !q.isFetchNextPageError && (
          <div style={{ padding: 12 }}>
            <div className="alert">
              <span style={{ flex: 1 }}>{(q.error as Error).message}</span>
              <button className="btn small" onClick={() => void q.refetch()}>
                {t('common.retry')}
              </button>
            </div>
          </div>
        )}
        {!q.isLoading && !q.error && !q.hasNextPage && items.length === 0 && (
          <div className="center-fill">
            {search ? <SearchX size={40} strokeWidth={1.2} /> : <Inbox size={40} strokeWidth={1.2} />}
            {search ? t('list.emptySearch', { q: search }) : t('list.empty')}
            {search && !wide && (
              <button className="btn small" onClick={() => setSearchScope(unified ? 'all' : 'account')}>
                {unified ? t('search.tryAll') : t('search.tryAccount')}
              </button>
            )}
            {wide && !searchTrash && (
              <button className="btn small" onClick={() => setSearchTrash(true)}>
                {t('search.tryTrash')}
              </button>
            )}
          </div>
        )}
        {groups.map((g) => (
          <div key={g.group + keyOf(g.items[0])}>
            {g.group && <div className="list-group">{t(`list.${g.group}`)}</div>}
            {g.items.map((m) => (
              <Row
                key={keyOf(m)}
                rowKey={keyOf(m)}
                m={m}
                account={(wide ? scope === 'all' && (accounts?.length ?? 0) > 1 : unified) && m.accountId ? accountById.get(m.accountId) : undefined}
                folder={wide && folderOf(m) ? mailboxLabel(folderOf(m)!) : undefined}
                focused={keyOf(m) === messageId && selected.size === 0}
                selected={selected.has(keyOf(m))}
                showTo={showTo(m)}
                onClick={onClick}
                onOpenWindow={onOpenWindow}
                onCheck={onCheck}
                onContext={onContext}
                onDragStart={onDragStart}
                onQuick={onQuick}
              />
            ))}
          </div>
        ))}
        <div ref={sentinel} />
        {q.isFetchingNextPage && (
          <div className="list-footer">
            <Spinner />
          </div>
        )}
        {(q.isFetchNextPageError || failedLater.length > 0) && !q.isFetchingNextPage && (
          <div style={{ padding: 12 }}>
            <div className="alert">
              <span style={{ flex: 1 }}>
                {q.isFetchNextPageError
                  ? (q.error as Error).message
                  : t('nav.unifiedFailed', { names: failedLater.map((id) => accountById.get(id)?.name ?? id).join(', ') })}
              </span>
              <button className="btn small" onClick={() => void (q.isFetchNextPageError ? q.fetchNextPage() : q.refetch())}>
                {t('common.retry')}
              </button>
            </div>
          </div>
        )}
        {capped && (
          <div style={{ padding: 12 }}>
            <div className="alert info">{t('search.capped', { max: UNIFIED_MAX })}</div>
          </div>
        )}
      </div>
      {menu.element}
    </>
  );
}
