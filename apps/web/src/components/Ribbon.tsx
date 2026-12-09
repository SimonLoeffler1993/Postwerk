import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Archive,
  CalendarDays,
  ChevronDown,
  ChevronUp,
  Columns2,
  Flag,
  FolderInput,
  Forward,
  Info,
  Keyboard,
  Mail,
  MailOpen,
  Monitor,
  Moon,
  PanelBottom,
  PanelLeft,
  PanelRightClose,
  RefreshCw,
  Reply,
  ReplyAll,
  Rows3,
  Rows4,
  Settings,
  ShieldAlert,
  SquarePen,
  Sun,
  Trash2,
} from 'lucide-react';
import { useMe, usePrefsMutation, useMailboxes } from '../api/hooks';
import { useMailActions } from '../lib/mail';
import { useUi } from '../store/ui';
import { useMenu } from './primitives';
import { folderMenuItems } from './NavPane';

type Tab = 'home' | 'view' | 'help';

function RBtn({
  icon,
  label,
  onClick,
  large,
  disabled,
  active,
  primary,
  title,
}: {
  icon: ReactNode;
  label: string;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  large?: boolean;
  disabled?: boolean;
  active?: boolean;
  primary?: boolean;
  title?: string;
}) {
  return (
    <button
      className={`r-btn${large ? ' large' : ''}${active ? ' active' : ''}${primary ? ' primary-action' : ''}`}
      onClick={onClick}
      disabled={disabled}
      title={title ?? label}
      aria-pressed={active}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="r-group" role="group" aria-label={label}>
      <div className="r-group-items">{children}</div>
      <div className="r-group-label">{label}</div>
    </div>
  );
}

export function Ribbon() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<Tab>('home');
  const { data: me } = useMe();
  const prefs = usePrefsMutation();
  const p = me?.prefs;
  const collapsed = !!p?.ribbonCollapsed;
  const a = useMailActions();
  // Ordner für „Verschieben nach…“: Postfach der ausgewählten Nachrichten
  const { data: mailboxes } = useMailboxes(a.moveAccountId);
  const menu = useMenu();
  const openSettings = useUi((s) => s.openSettings);
  const setShortcutsOpen = useUi((s) => s.setShortcutsOpen);
  const single = a.targetIds.length === 1;

  const L = collapsed ? 16 : 24;
  const S = 16;
  const big = !collapsed;

  return (
    <div className={`ribbon${collapsed ? ' simple' : ''}`}>
      <div className="ribbon-tabs" role="tablist">
        {(['home', 'view', 'help'] as Tab[]).map((k) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`ribbon-tab${tab === k ? ' active' : ''}`} onClick={() => setTab(k)}>
            {t(`ribbon.${k}`)}
          </button>
        ))}
        <div className="spacer" />
        <button
          className="icon-btn"
          title={collapsed ? t('ribbon.expand') : t('ribbon.collapse')}
          onClick={() => prefs.mutate({ ribbonCollapsed: !collapsed })}
        >
          {collapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
        </button>
      </div>

      <div className="ribbon-body" role="toolbar">
        {tab === 'home' && (
          <>
            <Group label={t('ribbon.groupNew')}>
              <RBtn large={big} primary icon={<SquarePen size={L} />} label={t('ribbon.newMail')} onClick={() => void a.compose('new')} />
            </Group>
            <Group label={t('ribbon.groupDelete')}>
              <RBtn large={big} icon={<Trash2 size={L} />} label={t('ribbon.delete')} disabled={!a.hasTarget || !a.canWrite} onClick={() => a.remove()} />
              <RBtn large={big} icon={<Archive size={L} />} label={t('ribbon.archive')} disabled={!a.hasTarget || !a.canArchive} onClick={() => a.archive()} />
              <RBtn large={big} icon={<ShieldAlert size={L} />} label={t('ribbon.junk')} disabled={!a.hasTarget || !a.canJunk} onClick={() => a.junk()} />
            </Group>
            <Group label={t('ribbon.groupRespond')}>
              <RBtn large={big} icon={<Reply size={L} />} label={t('ribbon.reply')} disabled={!single} onClick={() => void a.compose('reply')} />
              <RBtn large={big} icon={<ReplyAll size={L} />} label={t('ribbon.replyAll')} disabled={!single} onClick={() => void a.compose('replyAll')} />
              <RBtn large={big} icon={<Forward size={L} />} label={t('ribbon.forward')} disabled={!single} onClick={() => void a.compose('forward')} />
            </Group>
            <Group label={t('ribbon.groupMove')}>
              <RBtn
                large={big}
                icon={<FolderInput size={L} />}
                label={t('ribbon.moveTo')}
                disabled={!a.hasTarget || !a.canMove}
                onClick={(e) => menu.open(e.currentTarget, folderMenuItems(mailboxes ?? [], (id) => a.moveTo(id), a.currentMailbox?.id, a.moveAccount))}
              />
            </Group>
            <Group label={t('ribbon.groupTags')}>
              <div className="r-stack">
                <RBtn icon={<MailOpen size={S} />} label={t('ribbon.markRead')} disabled={!a.hasTarget || !a.canSeen} onClick={() => a.setSeen(true)} />
                <RBtn icon={<Mail size={S} />} label={t('ribbon.markUnread')} disabled={!a.hasTarget || !a.canSeen} onClick={() => a.setSeen(false)} />
                <RBtn icon={<Flag size={S} />} label={t('ribbon.flag')} disabled={!a.hasTarget || !a.canWrite} onClick={a.toggleFlag} />
              </div>
            </Group>
            <Group label={t('ribbon.groupSync')}>
              <RBtn large={big} icon={<RefreshCw size={L} />} label={t('ribbon.sync')} onClick={a.refresh} />
            </Group>
          </>
        )}

        {tab === 'view' && p && (
          <>
            <Group label={t('ribbon.groupLayout')}>
              <RBtn large={big} icon={<Columns2 size={L} />} label={`${t('ribbon.readingPane')}: ${t('ribbon.paneRight')}`} active={p.readingPane === 'right'} onClick={() => prefs.mutate({ readingPane: 'right' })} />
              <RBtn large={big} icon={<PanelBottom size={L} />} label={t('ribbon.paneBottom')} active={p.readingPane === 'bottom'} onClick={() => prefs.mutate({ readingPane: 'bottom' })} />
              <RBtn large={big} icon={<PanelRightClose size={L} />} label={t('ribbon.paneOff')} active={p.readingPane === 'off'} onClick={() => prefs.mutate({ readingPane: 'off' })} />
              <RBtn large={big} icon={<PanelLeft size={L} />} label={t('ribbon.folderPane')} active={p.showNavPane} onClick={() => prefs.mutate({ showNavPane: !p.showNavPane })} />
              <RBtn large={big} icon={<CalendarDays size={L} />} label={t('ribbon.agendaPane')} active={!p.agendaCollapsed} onClick={() => prefs.mutate({ agendaCollapsed: !p.agendaCollapsed })} />
            </Group>
            <Group label={t('ribbon.groupTheme')}>
              <div className="r-stack">
                <RBtn icon={<Sun size={S} />} label={t('ribbon.light')} active={p.theme === 'light'} onClick={() => prefs.mutate({ theme: 'light' })} />
                <RBtn icon={<Moon size={S} />} label={t('ribbon.dark')} active={p.theme === 'dark'} onClick={() => prefs.mutate({ theme: 'dark' })} />
                <RBtn icon={<Monitor size={S} />} label={t('ribbon.system')} active={p.theme === 'system'} onClick={() => prefs.mutate({ theme: 'system' })} />
              </div>
            </Group>
            <Group label={t('ribbon.groupDensity')}>
              <div className="r-stack">
                <RBtn icon={<Rows3 size={S} />} label={t('ribbon.comfortable')} active={p.density === 'comfortable'} onClick={() => prefs.mutate({ density: 'comfortable' })} />
                <RBtn icon={<Rows4 size={S} />} label={t('ribbon.compact')} active={p.density === 'compact'} onClick={() => prefs.mutate({ density: 'compact' })} />
              </div>
            </Group>
            <Group label={t('ribbon.groupSettings')}>
              <RBtn large={big} icon={<Settings size={L} />} label={t('ribbon.settings')} onClick={() => openSettings('appearance')} />
            </Group>
          </>
        )}

        {tab === 'help' && (
          <Group label={t('ribbon.groupHelp')}>
            <RBtn large={big} icon={<Keyboard size={L} />} label={t('ribbon.shortcuts')} onClick={() => setShortcutsOpen(true)} />
            <RBtn large={big} icon={<Info size={L} />} label={t('ribbon.about')} onClick={() => openSettings('about')} />
          </Group>
        )}
      </div>
      {menu.element}
    </div>
  );
}
