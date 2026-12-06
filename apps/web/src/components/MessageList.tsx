import { memo, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import {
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
  Inbox,
} from 'lucide-react';
import type { MessageSummaryDTO } from '@postwerk/shared';
import { useMailboxes, useMessages, useFlagMutation } from '../api/hooks';
import { useMailActions, useMailRoute } from '../lib/mail';
import { displayName, formatListDate, groupMessages, mailboxLabel } from '../lib/format';
import { toast, useUi } from '../store/ui';
import { Avatar, Spinner, useMenu } from './primitives';
import { DRAG_TYPE, folderMenuItems } from './NavPane';

interface RowProps {
  m: MessageSummaryDTO;
  focused: boolean;
  selected: boolean;
  showTo: boolean;
  onClick: (e: React.MouseEvent, m: MessageSummaryDTO) => void;
  onCheck: (m: MessageSummaryDTO) => void;
  onContext: (e: React.MouseEvent, m: MessageSummaryDTO) => void;
  onDragStart: (e: React.DragEvent, m: MessageSummaryDTO) => void;
  onQuick: (action: 'delete' | 'seen' | 'flag', m: MessageSummaryDTO) => void;
}

const Row = memo(function Row({ m, focused, selected, showTo, onClick, onCheck, onContext, onDragStart, onQuick }: RowProps) {
  const { t } = useTranslation();
  const person = showTo ? m.to[0] : m.from[0];
  const name = showTo ? `${t('reader.to')}: ${m.to.map((a) => displayName(a)).join(', ') || '—'}` : displayName(person);
  return (
    <div
      className={`msg${m.seen ? '' : ' unread'}${selected ? ' selected' : ''}${focused ? ' focused' : ''}`}
      onClick={(e) => onClick(e, m)}
      onContextMenu={(e) => onContext(e, m)}
      draggable
      onDragStart={(e) => onDragStart(e, m)}
      role="option"
      aria-selected={selected || focused}
      data-id={m.id}
    >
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

export function MessageList() {
  const { t } = useTranslation();
  const { accountId, mailboxId, messageId, go } = useMailRoute();
  const filter = useUi((s) => s.filter);
  const setFilter = useUi((s) => s.setFilter);
  const search = useUi((s) => s.search);
  const selected = useUi((s) => s.selected);
  const anchorId = useUi((s) => s.anchorId);
  const setSelected = useUi((s) => s.setSelected);
  const { data: mailboxes } = useMailboxes(accountId);
  const mailbox = mailboxes?.find((m) => m.id === mailboxId);
  const q = useMessages(accountId, mailboxId, filter, search);
  const flag = useFlagMutation();
  const actions = useMailActions();
  const menu = useMenu();
  const sentinel = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const seen = new Set<string>();
    return (q.data?.pages.flatMap((p) => p.items) ?? []).filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }, [q.data]);
  const groups = useMemo(() => groupMessages(items), [items]);
  const total = q.data?.pages[0]?.total ?? 0;
  const showTo = mailbox?.role === 'sent' || mailbox?.role === 'drafts';

  useEffect(() => {
    useUi.getState().setVisibleIds(items.map((m) => m.id));
  }, [items]);

  // Endlos-Scrollen
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && q.hasNextPage && !q.isFetchingNextPage) void q.fetchNextPage();
      },
      { root: scroller.current, rootMargin: '400px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [q.hasNextPage, q.isFetchingNextPage, q.fetchNextPage, q]);

  // Fokussierte Nachricht sichtbar halten
  useEffect(() => {
    if (!messageId) return;
    const el = scroller.current?.querySelector(`[data-id="${CSS.escape(messageId)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [messageId]);

  // Scroll-Position bei Ordnerwechsel zurücksetzen
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [accountId, mailboxId, filter, search]);

  const onClick = (e: React.MouseEvent, m: MessageSummaryDTO) => {
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(selected);
      if (messageId && !next.size) next.add(messageId);
      if (next.has(m.id)) next.delete(m.id);
      else next.add(m.id);
      setSelected(next, m.id);
      return;
    }
    if (e.shiftKey) {
      const ids = items.map((x) => x.id);
      const from = ids.indexOf(anchorId ?? messageId ?? m.id);
      const to = ids.indexOf(m.id);
      const [a, b] = from < to ? [from, to] : [to, from];
      setSelected(new Set(ids.slice(Math.max(0, a), b + 1)), anchorId ?? messageId ?? m.id);
      return;
    }
    setSelected(new Set(), m.id);
    useUi.getState().setMobileView('message');
    if (accountId && mailboxId) go(accountId, mailboxId, m.id);
  };

  const onCheck = (m: MessageSummaryDTO) => {
    const next = new Set(selected);
    if (next.has(m.id)) next.delete(m.id);
    else next.add(m.id);
    setSelected(next, m.id);
  };

  const onDragStart = (e: React.DragEvent, m: MessageSummaryDTO) => {
    if (!actions.canWrite) {
      e.preventDefault();
      return;
    }
    const ids = selected.has(m.id) ? [...selected] : [m.id];
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ accountId, mailboxId, ids }));
    e.dataTransfer.setData('text/plain', `${ids.length} E-Mail(s)`);
    e.dataTransfer.effectAllowed = 'move';
  };

  const onQuick = (action: 'delete' | 'seen' | 'flag', m: MessageSummaryDTO) => {
    if (!accountId) return;
    if (action === 'seen' ? !actions.canSeen : !actions.canWrite) {
      toast(t('share.readOnly'), { kind: 'error' });
      return;
    }
    if (action === 'seen') flag.mutate({ accountId, ids: [m.id], seen: !m.seen, mailboxId });
    if (action === 'flag') flag.mutate({ accountId, ids: [m.id], flagged: !m.flagged, mailboxId });
    if (action === 'delete') actions.remove(false, [m.id]);
  };

  const onContext = (e: React.MouseEvent, m: MessageSummaryDTO) => {
    e.preventDefault();
    if (!selected.has(m.id)) {
      setSelected(new Set([m.id]), m.id);
    }
    const multi = selected.has(m.id) && selected.size > 1;
    const open = () => accountId && mailboxId && go(accountId, mailboxId, m.id);
    menu.open(e, [
      ...(!multi
        ? ([
            { label: t('ribbon.reply'), icon: <Reply size={16} />, onClick: () => (open(), setTimeout(() => void actions.compose('reply'), 50)) },
            { label: t('ribbon.replyAll'), icon: <ReplyAll size={16} />, onClick: () => (open(), setTimeout(() => void actions.compose('replyAll'), 50)) },
            { label: t('ribbon.forward'), icon: <Forward size={16} />, onClick: () => (open(), setTimeout(() => void actions.compose('forward'), 50)) },
            'sep',
          ] as const)
        : []),
      { label: t('ribbon.markRead'), icon: <MailOpen size={16} />, onClick: () => actions.setSeen(true), disabled: !actions.canSeen },
      { label: t('ribbon.markUnread'), icon: <Mail size={16} />, onClick: () => actions.setSeen(false), disabled: !actions.canSeen },
      { label: m.flagged ? t('ribbon.unflag') : t('ribbon.flag'), icon: <Flag size={16} />, onClick: actions.toggleFlag, disabled: !actions.canWrite },
      ...(actions.canWrite
        ? ([
            'sep',
            { header: t('ribbon.moveTo') },
            ...folderMenuItems(mailboxes ?? [], (id) => actions.moveTo(id), mailboxId, actions.account),
            'sep',
            { label: t('ribbon.delete'), icon: <Trash2 size={16} />, danger: true, onClick: () => actions.remove() },
          ] as const)
        : []),
    ]);
  };

  if (!accountId || !mailboxId) {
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
          onChange={() => setSelected(allSelected ? new Set() : new Set(items.map((m) => m.id)), null)}
          title={t('list.selectAll')}
          aria-label={t('list.selectAll')}
        />
        <h2>{search ? t('list.searchResults') : mailbox ? mailboxLabel(mailbox) : ''}</h2>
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
      </div>
      <div ref={scroller} className={`list-scroll${selected.size > 0 ? ' multiselect' : ''}`} role="listbox" aria-multiselectable>
        {q.isLoading && (
          <div className="center-fill">
            <Spinner large />
          </div>
        )}
        {q.error && (
          <div style={{ padding: 12 }}>
            <div className="alert">
              <span style={{ flex: 1 }}>{(q.error as Error).message}</span>
              <button className="btn small" onClick={() => void q.refetch()}>
                {t('common.retry')}
              </button>
            </div>
          </div>
        )}
        {!q.isLoading && !q.error && items.length === 0 && (
          <div className="center-fill">
            <Inbox size={40} strokeWidth={1.2} />
            {search ? t('list.emptySearch', { q: search }) : t('list.empty')}
          </div>
        )}
        {groups.map((g) => (
          <div key={g.group + g.items[0].id}>
            <div className="list-group">{t(`list.${g.group}`)}</div>
            {g.items.map((m) => (
              <Row
                key={m.id}
                m={m}
                focused={m.id === messageId && selected.size === 0}
                selected={selected.has(m.id)}
                showTo={showTo}
                onClick={onClick}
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
      </div>
      {menu.element}
    </>
  );
}
