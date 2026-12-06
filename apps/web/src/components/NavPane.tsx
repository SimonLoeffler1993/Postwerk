import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Archive,
  ChevronRight,
  FileText,
  Folder,
  FolderPlus,
  Inbox,
  MailCheck,
  Pencil,
  Plus,
  RefreshCw,
  Send,
  ShieldAlert,
  Star,
  Trash2,
} from 'lucide-react';
import type { AccountDTO, MailboxDTO } from '@postwerk/shared';
import { api } from '../api/client';
import { accountUrl, keys, useAccounts, useMailboxes, useMoveMutation } from '../api/hooks';
import { useMailActions, useMailRoute } from '../lib/mail';
import { buildFolderTree, mailboxLabel, type FolderNode } from '../lib/format';
import { confirmDialog, promptDialog, toast, useUi } from '../store/ui';
import { Spinner, useMenu, type MenuEntry } from './primitives';

export const DRAG_TYPE = 'application/x-postwerk-messages';

export function roleIcon(role: MailboxDTO['role'], size = 18): ReactNode {
  switch (role) {
    case 'inbox':
      return <Inbox size={size} />;
    case 'sent':
      return <Send size={size} />;
    case 'drafts':
      return <FileText size={size} />;
    case 'trash':
      return <Trash2 size={size} />;
    case 'junk':
      return <ShieldAlert size={size} />;
    case 'archive':
      return <Archive size={size} />;
    default:
      return <Folder size={size} />;
  }
}

/** Ordnerliste als Menü (für "Verschieben nach") */
export function folderMenuItems(list: MailboxDTO[], onPick: (id: string) => void, excludeId?: string): MenuEntry[] {
  const out: MenuEntry[] = [];
  const walk = (nodes: FolderNode[]) => {
    for (const n of nodes) {
      out.push({
        label: mailboxLabel(n.mailbox),
        icon: roleIcon(n.mailbox.role, 16),
        onClick: () => onPick(n.mailbox.id),
        disabled: n.mailbox.id === excludeId,
        indent: n.depth,
      });
      walk(n.children);
    }
  };
  walk(buildFolderTree(list));
  return out;
}

function FolderItem({
  account,
  node,
  selectedId,
  onContext,
}: {
  account: AccountDTO;
  node: FolderNode;
  selectedId?: string;
  onContext: (e: React.MouseEvent, account: AccountDTO, mb: MailboxDTO) => void;
}) {
  const { go, accountId } = useMailRoute();
  const collapsed = useUi((s) => s.collapsedFolders[`${account.id}:${node.mailbox.id}`]);
  const toggle = useUi((s) => s.toggleFolder);
  const move = useMoveMutation();
  const { t } = useTranslation();
  const [over, setOver] = useState(false);
  const mb = node.mailbox;
  const selected = accountId === account.id && selectedId === mb.id;
  const showCount = mb.role === 'drafts' ? mb.total : mb.unread;

  return (
    <>
      <div
        className={`folder${selected ? ' selected' : ''}${over ? ' drop-target' : ''}`}
        style={{ paddingLeft: 8 + node.depth * 16 }}
        onClick={() => {
          useUi.getState().clearSelection();
          useUi.getState().setMobileView('list');
          go(account.id, mb.id);
        }}
        onContextMenu={(e) => onContext(e, account, mb)}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes(DRAG_TYPE)) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setOver(true);
          }
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          setOver(false);
          const raw = e.dataTransfer.getData(DRAG_TYPE);
          if (!raw) return;
          const data = JSON.parse(raw) as { accountId: string; ids: string[]; mailboxId: string };
          if (data.accountId !== account.id || data.mailboxId === mb.id) return;
          e.preventDefault();
          move.mutate(
            { accountId: account.id, ids: data.ids, targetMailboxId: mb.id },
            { onError: (err) => toast((err as Error).message, { kind: 'error' }) },
          );
          useUi.getState().clearSelection();
          toast(t('toast.moved', { count: data.ids.length }));
        }}
        role="treeitem"
        aria-selected={selected}
        title={mailboxLabel(mb)}
      >
        <span
          className="f-toggle"
          onClick={(e) => {
            if (!node.children.length) return;
            e.stopPropagation();
            toggle(`${account.id}:${mb.id}`);
          }}
        >
          {node.children.length > 0 && <ChevronRight size={14} className={`chev${collapsed ? '' : ' open'}`} />}
        </span>
        <span className="f-icon">{roleIcon(mb.role)}</span>
        <span className="f-name">{mailboxLabel(mb)}</span>
        {showCount > 0 && <span className="f-count">{showCount}</span>}
      </div>
      {!collapsed &&
        node.children.map((c) => (
          <FolderItem key={c.mailbox.id} account={account} node={c} selectedId={selectedId} onContext={onContext} />
        ))}
    </>
  );
}

function AccountTree({
  account,
  onContext,
}: {
  account: AccountDTO;
  onContext: (e: React.MouseEvent, account: AccountDTO, mb: MailboxDTO) => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { mailboxId, accountId } = useMailRoute();
  const collapsed = useUi((s) => s.collapsedAccounts[account.id]);
  const toggle = useUi((s) => s.toggleAccount);
  const status = useUi((s) => s.accountStatus[account.id]);
  const { data, isLoading, error, refetch } = useMailboxes(account.id);
  const menu = useMenu();
  const tree = data ? buildFolderTree(data) : [];
  const unreadInbox = data?.find((m) => m.role === 'inbox')?.unread ?? 0;

  const createFolder = async () => {
    const name = await promptDialog({ title: t('nav.newFolder'), input: { label: t('nav.folderName') } });
    if (!name) return;
    try {
      await api.post(`${accountUrl(account.id)}/mailboxes`, { name });
      void qc.invalidateQueries({ queryKey: keys.mailboxes(account.id) });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  return (
    <div className="nav-account">
      <div
        className="nav-account-head"
        onClick={() => toggle(account.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          menu.open(e, [
            { label: t('nav.newFolder'), icon: <FolderPlus size={16} />, onClick: createFolder },
            { label: t('nav.refresh'), icon: <RefreshCw size={16} />, onClick: () => void refetch() },
            'sep',
            { label: t('ribbon.settings'), icon: <Pencil size={16} />, onClick: () => useUi.getState().openSettings(`account:${account.id}`) },
          ]);
        }}
        title={account.email}
      >
        <ChevronRight size={16} className={`chev${collapsed ? '' : ' open'}`} />
        <span className="acc-color" style={{ background: account.color }} />
        <span className="acc-name">{account.name}</span>
        {(error || status?.status === 'error') && (
          <span className="status-err" title={(error as Error)?.message ?? status?.error ?? t('nav.connectionError')}>
            <AlertCircle size={16} />
          </span>
        )}
        {collapsed && unreadInbox > 0 && <span className="f-count">{unreadInbox}</span>}
      </div>
      {!collapsed && (
        <div role="group">
          {isLoading && (
            <div style={{ padding: '6px 28px' }}>
              <Spinner />
            </div>
          )}
          {error && (
            <div className="alert" style={{ margin: '4px 8px' }}>
              <span style={{ flex: 1 }}>{(error as Error).message}</span>
              <button className="btn small" onClick={() => void refetch()}>
                {t('common.retry')}
              </button>
            </div>
          )}
          {tree.map((n) => (
            <FolderItem
              key={n.mailbox.id}
              account={account}
              node={n}
              selectedId={accountId === account.id ? mailboxId : undefined}
              onContext={onContext}
            />
          ))}
        </div>
      )}
      {menu.element}
    </div>
  );
}

export function NavPane() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: accounts, isLoading } = useAccounts();
  const { go, accountId, mailboxId } = useMailRoute();
  const actions = useMailActions();
  const menu = useMenu();

  const onFolderContext = (e: React.MouseEvent, account: AccountDTO, mb: MailboxDTO) => {
    e.preventDefault();
    const refresh = () => {
      void qc.invalidateQueries({ queryKey: keys.mailboxes(account.id) });
      void qc.invalidateQueries({ queryKey: ['messages', account.id] });
    };
    const run = async (fn: () => Promise<unknown>) => {
      try {
        await fn();
        refresh();
      } catch (err) {
        toast((err as Error).message, { kind: 'error' });
      }
    };
    menu.open(e, [
      {
        label: t('nav.markAllRead'),
        icon: <MailCheck size={16} />,
        disabled: mb.unread === 0,
        onClick: () => void actions.markAllRead(account.id, mb.id).catch((err) => toast((err as Error).message, { kind: 'error' })),
      },
      {
        label: t('nav.newSubfolder'),
        icon: <FolderPlus size={16} />,
        onClick: async () => {
          const name = await promptDialog({ title: t('nav.newSubfolder'), input: { label: t('nav.folderName') } });
          if (name) void run(() => api.post(`${accountUrl(account.id)}/mailboxes`, { name, parentId: mb.id }));
        },
      },
      'sep',
      {
        label: t('nav.renameFolder'),
        icon: <Pencil size={16} />,
        disabled: !!mb.role,
        onClick: async () => {
          const name = await promptDialog({ title: t('nav.renameFolder'), input: { label: t('nav.folderName'), value: mb.name } });
          if (name && name !== mb.name) void run(() => api.post(`${accountUrl(account.id)}/mailboxes/rename`, { id: mb.id, name }));
        },
      },
      {
        label: t('nav.deleteFolder'),
        icon: <Trash2 size={16} />,
        danger: true,
        disabled: !!mb.role,
        onClick: async () => {
          const ok = await confirmDialog({
            title: t('nav.deleteFolder'),
            message: t('nav.confirmDeleteFolder', { name: mb.name }),
            danger: true,
            confirmLabel: t('common.delete'),
          });
          if (!ok) return;
          await run(() => api.post(`${accountUrl(account.id)}/mailboxes/delete`, { id: mb.id }));
          if (accountId === account.id && mailboxId === mb.id) go(account.id);
        },
      },
    ]);
  };

  return (
    <nav className="nav" aria-label={t('nav.accounts')}>
      {accounts && accounts.length > 0 && <Favorites accounts={accounts} />}
      <div className="nav-section-title">
        <span style={{ flex: 1 }}>{t('nav.accounts')}</span>
        <button className="icon-btn" style={{ width: 24, height: 24 }} title={t('nav.addAccount')} onClick={() => useUi.getState().openSettings('account:new')}>
          <Plus size={16} />
        </button>
      </div>
      {isLoading && (
        <div style={{ padding: 12 }}>
          <Spinner />
        </div>
      )}
      {accounts?.length === 0 && (
        <div style={{ padding: '8px 10px' }}>
          <p className="muted" style={{ marginTop: 0 }}>
            {t('nav.noAccounts')}
          </p>
          <button className="btn primary" onClick={() => useUi.getState().openSettings('account:new')}>
            <Plus size={16} /> {t('nav.addAccount')}
          </button>
        </div>
      )}
      <div role="tree">
        {accounts?.map((a) => (
          <AccountTree key={a.id} account={a} onContext={onFolderContext} />
        ))}
      </div>
      {menu.element}
    </nav>
  );
}

/** Posteingänge aller Postfächer als Favoriten */
function Favorites({ accounts }: { accounts: AccountDTO[] }) {
  const { t } = useTranslation();
  const { go, accountId, mailboxId } = useMailRoute();
  return (
    <>
      <div className="nav-section-title">
        <Star size={12} /> {t('nav.favorites')}
      </div>
      {accounts.map((a) => (
        <FavoriteInbox key={a.id} account={a} selected={accountId === a.id} selectedMailbox={mailboxId} go={go} multi={accounts.length > 1} />
      ))}
    </>
  );
}

function FavoriteInbox({
  account,
  selected,
  selectedMailbox,
  go,
  multi,
}: {
  account: AccountDTO;
  selected: boolean;
  selectedMailbox?: string;
  go: (a?: string, m?: string) => void;
  multi: boolean;
}) {
  const { t } = useTranslation();
  const { data } = useMailboxes(account.id);
  const inbox = data?.find((m) => m.role === 'inbox');
  if (!inbox) return null;
  const isSel = selected && selectedMailbox === inbox.id;
  return (
    <div
      className={`folder${isSel ? ' selected' : ''}`}
      style={{ paddingLeft: 24 }}
      onClick={() => {
        useUi.getState().clearSelection();
        useUi.getState().setMobileView('list');
        go(account.id, inbox.id);
      }}
      title={account.email}
    >
      <span className="f-icon" style={{ color: account.color }}>
        <Inbox size={18} />
      </span>
      <span className="f-name">{multi ? `${t('roles.inbox')} · ${account.name}` : t('roles.inbox')}</span>
      {inbox.unread > 0 && <span className="f-count">{inbox.unread}</span>}
    </div>
  );
}
