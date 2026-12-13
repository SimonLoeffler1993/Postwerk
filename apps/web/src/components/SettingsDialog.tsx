import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, GripVertical, Bell, CalendarDays, Cloud, Info, Mail, Palette, Plus, Shield, Users, Download, ChevronRight, Trash2, UsersRound, Pencil, TextQuote } from 'lucide-react';
import type { GroupDTO, Protocol, UserDTO } from '@postwerk/shared';
import { api } from '../api/client';
import { useAccountOrder, useAccounts, useMe, usePrefsMutation, useSetupStatus } from '../api/hooks';
import { confirmDialog, promptDialog, toast, useUi } from '../store/ui';
import { ACCENTS } from '../lib/theme';
import { disablePush, enablePush, isPushActive, pushSupported } from '../lib/push';
import { setLanguage } from '../i18n';
import { Dialog, Spinner } from './primitives';
import { AccountEditor } from './AccountEditor';
import { NextcloudSection } from './NextcloudSettings';
import { PimSection } from './PimSettings';
import { SnippetsSection } from './SnippetSettings';
import { MailtoSettings } from './MailtoSettings';
import { getInstallPrompt, isStandalone } from '../lib/install';

type Section = 'accounts' | 'snippets' | 'nextcloud' | 'pim' | 'appearance' | 'notifications' | 'install' | 'security' | 'users' | 'groups' | 'about';

export const PROTOCOL_LABEL: Record<Protocol, string> = { imap: 'IMAP/SMTP', jmap: 'JMAP', eas: 'ActiveSync' };

export function SettingsDialog() {
  const { t } = useTranslation();
  const open = useUi((s) => s.settingsOpen);
  const setOpen = useUi((s) => s.openSettings);
  const { data: me } = useMe();
  if (!open) return null;

  const [section, sub] = open.includes(':') ? (['accounts', open.split(':')[1]] as const) : ([open as Section, null] as const);
  const go = (s: string) => setOpen(s);
  const items: { key: Section; icon: React.ReactNode; label: string; admin?: boolean }[] = [
    { key: 'accounts', icon: <Mail size={18} />, label: t('settings.accounts') },
    { key: 'snippets', icon: <TextQuote size={18} />, label: t('snippets.title') },
    { key: 'nextcloud', icon: <Cloud size={18} />, label: t('nextcloud.title') },
    { key: 'pim', icon: <CalendarDays size={18} />, label: t('pim.title') },
    { key: 'appearance', icon: <Palette size={18} />, label: t('settings.appearance') },
    { key: 'notifications', icon: <Bell size={18} />, label: t('settings.notifications') },
    { key: 'install', icon: <Download size={18} />, label: t('settings.installNav') },
    { key: 'security', icon: <Shield size={18} />, label: t('settings.security') },
    { key: 'users', icon: <Users size={18} />, label: t('settings.users'), admin: true },
    { key: 'groups', icon: <UsersRound size={18} />, label: t('groups.title'), admin: true },
    { key: 'about', icon: <Info size={18} />, label: t('settings.about') },
  ];

  return (
    <Dialog title={t('settings.title')} onClose={() => setOpen(null)} wide>
      <div className="settings" style={{ margin: '-8px -24px -16px', height: 'calc(100% + 24px)' }}>
        <div className="settings-nav" role="tablist">
          {items
            .filter((i) => !i.admin || me?.user.isAdmin)
            .map((i) => (
              <button key={i.key} role="tab" aria-selected={section === i.key} className={section === i.key ? 'active' : ''} onClick={() => go(i.key)}>
                {i.icon} {i.label}
              </button>
            ))}
        </div>
        <div className="settings-content">
          {section === 'accounts' && <AccountsSection sub={sub} go={go} />}
          {section === 'snippets' && <SnippetsSection />}
          {section === 'nextcloud' && <NextcloudSection />}
          {section === 'pim' && <PimSection />}
          {section === 'appearance' && <AppearanceSection />}
          {section === 'notifications' && <NotificationsSection />}
          {section === 'install' && <InstallSection />}
          {section === 'security' && <SecuritySection />}
          {section === 'users' && me?.user.isAdmin && <UsersSection selfId={me.user.id} />}
          {section === 'groups' && me?.user.isAdmin && <GroupsSection />}
          {section === 'about' && <AboutSection />}
        </div>
      </div>
    </Dialog>
  );
}

function AccountsSection({ sub, go }: { sub: string | null; go: (s: string) => void }) {
  const { t } = useTranslation();
  const { data: accounts, isLoading } = useAccounts();
  const order = useAccountOrder();
  /** gezogenes Postfach und Ziel (vor/nach welcher Karte) */
  const [drag, setDrag] = useState<{ id: string; over: string | null; after: boolean } | null>(null);
  const saveOrder = (ids: string[]) => order.mutate(ids, { onError: (e) => toast((e as Error).message, { kind: 'error' }) });
  const move = (i: number, dir: -1 | 1) => {
    if (!accounts) return;
    const ids = accounts.map((a) => a.id);
    [ids[i], ids[i + dir]] = [ids[i + dir], ids[i]];
    saveOrder(ids);
  };
  if (sub) {
    const account = sub === 'new' ? undefined : accounts?.find((a) => a.id === sub);
    if (sub !== 'new' && !account) return isLoading ? <Spinner /> : null;
    return <AccountEditor key={sub} account={account} onDone={() => go('accounts')} />;
  }
  return (
    <>
      <h3>{t('settings.accounts')}</h3>
      {(accounts?.length ?? 0) > 1 && (
        <p className="muted" style={{ marginTop: 0 }}>
          {t('settings.accountOrderHint')}
        </p>
      )}
      {isLoading && <Spinner />}
      <div className="card-list">
        {accounts?.map((a, i) => (
          <div
            key={a.id}
            className={`card sortable${drag?.id === a.id ? ' dragging' : ''}${drag?.over === a.id ? ` drop-${drag.after ? 'after' : 'before'}` : ''}`}
            draggable={accounts.length > 1}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', a.id);
              setDrag({ id: a.id, over: null, after: false });
            }}
            onDragOver={(e) => {
              if (!drag || drag.id === a.id) return;
              e.preventDefault();
              const r = e.currentTarget.getBoundingClientRect();
              const after = e.clientY > r.top + r.height / 2;
              if (drag.over !== a.id || drag.after !== after) setDrag({ ...drag, over: a.id, after });
            }}
            onDrop={(e) => {
              e.preventDefault();
              if (drag?.over) {
                const ids = accounts.map((x) => x.id).filter((id) => id !== drag.id);
                ids.splice(ids.indexOf(drag.over) + (drag.after ? 1 : 0), 0, drag.id);
                saveOrder(ids);
              }
              setDrag(null);
            }}
            onDragEnd={() => setDrag(null)}
          >
            {accounts.length > 1 && <GripVertical size={16} className="muted drag-handle" aria-label={t('settings.dragToSort')} />}
            <button type="button" className="card-main" onClick={() => go(`account:${a.id}`)}>
            <span style={{ width: 12, height: 36, borderRadius: 4, background: a.color, flex: 'none' }} />
            <div className="grow">
              <div className="title">{a.name}</div>
              <div className="sub">
                {a.email} · {PROTOCOL_LABEL[a.protocol]}
                {a.access !== 'owner' && (
                  <>
                    {' · '}
                    {t('share.sharedBy', { name: a.owner?.displayName })} ({t(a.access === 'full' ? 'share.full' : 'share.read')})
                  </>
                )}
                {a.access === 'owner' && !!a.shares?.length && <> · {t('share.sharedWith', { count: a.shares.length })}</>}
              </div>
            </div>
            <ChevronRight size={18} className="muted" />
            </button>
            {accounts.length > 1 && (
              <div className="sort-btns">
                <button type="button" className="icon-btn" title={t('settings.moveUp')} aria-label={t('settings.moveUp')} disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp size={15} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  title={t('settings.moveDown')}
                  aria-label={t('settings.moveDown')}
                  disabled={i === accounts.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown size={15} />
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
      <button className="btn primary" style={{ marginTop: 12 }} onClick={() => go('account:new')}>
        <Plus size={16} /> {t('nav.addAccount')}
      </button>
    </>
  );
}

function AppearanceSection() {
  const { t, i18n } = useTranslation();
  const { data: me } = useMe();
  const prefs = usePrefsMutation();
  const p = me?.prefs;
  if (!p) return null;
  return (
    <>
      <h3>{t('settings.appearance')}</h3>
      <div className="settings-section">
        <div className="settings-row">
          <div>{t('settings.theme')}</div>
          <div className="segmented">
            {(['light', 'dark', 'system'] as const).map((v) => (
              <button key={v} className={p.theme === v ? 'active' : ''} onClick={() => prefs.mutate({ theme: v })}>
                {t(`ribbon.${v}`)}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-row" style={{ alignItems: 'flex-start' }}>
          <div>{t('settings.accent')}</div>
          <div className="swatches">
            {ACCENTS.map((a) => (
              <button
                key={a.value}
                className={`swatch${p.accent.toLowerCase() === a.value.toLowerCase() ? ' active' : ''}`}
                style={{ background: a.value }}
                title={a.name}
                aria-label={a.name}
                onClick={() => prefs.mutate({ accent: a.value })}
              />
            ))}
            <label className="swatch" style={{ background: 'conic-gradient(red, yellow, lime, aqua, blue, magenta, red)', position: 'relative' }} title={t('settings.customColor')}>
              <input
                type="color"
                value={p.accent}
                onChange={(e) => prefs.mutate({ accent: e.target.value })}
                style={{ opacity: 0, position: 'absolute', inset: 0, cursor: 'pointer' }}
              />
            </label>
          </div>
        </div>
        <div className="settings-row">
          <div>{t('settings.density')}</div>
          <div className="segmented">
            {(['comfortable', 'compact'] as const).map((v) => (
              <button key={v} className={p.density === v ? 'active' : ''} onClick={() => prefs.mutate({ density: v })}>
                {t(`ribbon.${v}`)}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-row">
          <div>{t('settings.readingPane')}</div>
          <div className="segmented">
            {(['right', 'bottom', 'off'] as const).map((v) => (
              <button key={v} className={p.readingPane === v ? 'active' : ''} onClick={() => prefs.mutate({ readingPane: v })}>
                {t(`ribbon.pane${v[0].toUpperCase()}${v.slice(1)}`)}
              </button>
            ))}
          </div>
        </div>
        <div className="settings-row">
          <div>{t('settings.language')}</div>
          <div className="segmented">
            {(['de', 'en'] as const).map((v) => (
              <button
                key={v}
                className={i18n.language === v ? 'active' : ''}
                onClick={() => {
                  setLanguage(v);
                  prefs.mutate({ language: v });
                }}
              >
                {v === 'de' ? 'Deutsch' : 'English'}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="settings-section">
        <label className="settings-row switch">
          <div>
            <div>{t('settings.remoteImages')}</div>
            <div className="desc">{t('settings.remoteImagesDesc')}</div>
          </div>
          <input type="checkbox" checked={p.loadRemoteImages} onChange={(e) => prefs.mutate({ loadRemoteImages: e.target.checked })} />
        </label>
      </div>
      <h3>{t('settings.receipts')}</h3>
      <div className="settings-section">
        <label className="settings-row switch">
          <div>
            <div>{t('settings.requestReadReceipt')}</div>
            <div className="desc">{t('settings.requestReadReceiptDesc')}</div>
          </div>
          <input type="checkbox" checked={p.requestReadReceipt} onChange={(e) => prefs.mutate({ requestReadReceipt: e.target.checked })} />
        </label>
        <label className="settings-row switch">
          <div>
            <div>{t('settings.requestDeliveryReceipt')}</div>
            <div className="desc">{t('settings.requestDeliveryReceiptDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={p.requestDeliveryReceipt}
            onChange={(e) => prefs.mutate({ requestDeliveryReceipt: e.target.checked })}
          />
        </label>
        <div className="settings-row">
          <div>
            <div>{t('settings.mdnResponse')}</div>
            <div className="desc">{t('settings.mdnResponseDesc')}</div>
          </div>
          <div className="segmented">
            {(['ask', 'always', 'never'] as const).map((v) => (
              <button key={v} className={p.mdnResponse === v ? 'active' : ''} onClick={() => prefs.mutate({ mdnResponse: v })}>
                {t(`settings.mdnResponse_${v}`)}
              </button>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function NotificationsSection() {
  const { t } = useTranslation();
  const [active, setActive] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const supported = pushSupported();

  useEffect(() => {
    void isPushActive().then(setActive);
  }, []);

  const toggle = async () => {
    setBusy(true);
    try {
      if (active) {
        await disablePush();
        setActive(false);
      } else {
        await enablePush();
        setActive(true);
      }
    } catch (e) {
      const msg = (e as Error).message;
      const text =
        msg === 'denied'
          ? t('settings.pushDenied')
          : msg === 'unsupported'
            ? t('settings.pushUnsupported')
            : msg === 'service'
              ? t('settings.pushServiceError')
              : msg;
      toast(text, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <h3>{t('settings.pushTitle')}</h3>
      <div className="settings-section">
        <p className="muted" style={{ marginTop: 0 }}>
          {t('settings.pushDesc')}
        </p>
        {!supported ? (
          <div className="alert warn">{t('settings.pushUnsupported')}</div>
        ) : typeof Notification !== 'undefined' && Notification.permission === 'denied' ? (
          <div className="alert warn">{t('settings.pushDenied')}</div>
        ) : (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button className={`btn ${active ? '' : 'primary'}`} onClick={() => void toggle()} disabled={busy || active === null}>
              {busy && <Spinner />} <Bell size={16} /> {active ? t('settings.pushDisable') : t('settings.pushEnable')}
            </button>
            {active && (
              <>
                <button className="btn" onClick={() => void api.post('/api/push/test')}>
                  {t('settings.pushTest')}
                </button>
                <span className="badge">{t('settings.pushActive')}</span>
              </>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function InstallSection() {
  const { t } = useTranslation();
  const [installAvailable, setInstallAvailable] = useState(!!getInstallPrompt());

  const install = async () => {
    const p = getInstallPrompt();
    if (!p) return;
    await p.prompt();
    setInstallAvailable(false);
  };

  return (
    <>
      <h3>{t('settings.installTitle')}</h3>
      <div className="settings-section">
        <p className="muted" style={{ marginTop: 0 }}>
          {t('settings.installDesc')}
        </p>
        {isStandalone() ? (
          <div className="alert info">{t('settings.installed')}</div>
        ) : installAvailable ? (
          <button className="btn primary" onClick={() => void install()}>
            <Download size={16} /> {t('settings.install')}
          </button>
        ) : (
          <p className="muted">{t('settings.installHint')}</p>
        )}
      </div>
      <MailtoSettings />
    </>
  );
}

function SecuritySection() {
  const { t } = useTranslation();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    setError(null);
    try {
      await api.post('/api/auth/password', { currentPassword: current, newPassword: next });
      toast(t('settings.passwordChanged'));
      setCurrent('');
      setNext('');
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      <h3>{t('settings.changePassword')}</h3>
      <div style={{ maxWidth: 380 }}>
        <div className="field">
          <label>{t('settings.currentPassword')}</label>
          <input className="input" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" />
        </div>
        <div className="field">
          <label>{t('settings.newPassword')}</label>
          <input className="input" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" />
          <span className="hint">{t('auth.passwordTooShort')}</span>
        </div>
        {error && <div className="alert">{error}</div>}
        <button className="btn primary" disabled={!current || next.length < 8} onClick={() => void save()}>
          {t('common.save')}
        </button>
      </div>
    </>
  );
}

function UsersSection({ selfId }: { selfId: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<UserDTO[]>('/api/users') });
  const settings = useQuery({ queryKey: ['admin-settings'], queryFn: () => api.get<{ allowRegistration: boolean }>('/api/admin/settings') });
  const setup = useSetupStatus();
  const [form, setForm] = useState<{ username: string; displayName: string; password: string; isAdmin: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = () => void qc.invalidateQueries({ queryKey: ['users'] });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      reload();
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  const create = async () => {
    if (!form) return;
    setError(null);
    try {
      await api.post('/api/users', form);
      setForm(null);
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <h3>{t('settings.userList')}</h3>
      <div className="settings-section">
        <label className="settings-row switch">
          <div>
            <div>{t('settings.allowRegistration')}</div>
            <div className="desc">{t('settings.allowRegistrationDesc')}</div>
          </div>
          <input
            type="checkbox"
            checked={!!settings.data?.allowRegistration}
            onChange={(e) =>
              void api.put('/api/admin/settings', { allowRegistration: e.target.checked }).then(() => {
                void settings.refetch();
                void setup.refetch();
              })
            }
          />
        </label>
      </div>
      <table className="simple">
        <thead>
          <tr>
            <th>{t('auth.username')}</th>
            <th>{t('auth.displayName')}</th>
            <th>{t('settings.admin')}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {users.data?.map((u) => (
            <tr key={u.id}>
              <td>{u.username}</td>
              <td>{u.displayName}</td>
              <td>
                <input
                  type="checkbox"
                  checked={u.isAdmin}
                  disabled={u.id === selfId}
                  onChange={(e) => void run(() => api.patch(`/api/users/${u.id}`, { isAdmin: e.target.checked }))}
                  style={{ accentColor: 'var(--accent)' }}
                />
              </td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                <button
                  className="btn small"
                  onClick={async () => {
                    const pw = await promptDialog({ title: t('settings.resetPassword'), input: { label: t('settings.newPassword') } });
                    if (pw) void run(() => api.patch(`/api/users/${u.id}`, { password: pw }));
                  }}
                >
                  {t('settings.resetPassword')}
                </button>{' '}
                {u.id !== selfId && (
                  <button
                    className="icon-btn"
                    title={t('common.delete')}
                    onClick={async () => {
                      const ok = await confirmDialog({
                        title: t('common.delete'),
                        message: t('settings.confirmDeleteUser', { name: u.username }),
                        danger: true,
                        confirmLabel: t('common.delete'),
                      });
                      if (ok) void run(() => api.del(`/api/users/${u.id}`));
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!form ? (
        <button className="btn primary" style={{ marginTop: 12 }} onClick={() => setForm({ username: '', displayName: '', password: '', isAdmin: false })}>
          <Plus size={16} /> {t('settings.addUser')}
        </button>
      ) : (
        <div className="card" style={{ flexDirection: 'column', alignItems: 'stretch', marginTop: 12 }}>
          <div className="row">
            <div className="field">
              <label>{t('auth.username')}</label>
              <input className="input" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoFocus />
            </div>
            <div className="field">
              <label>{t('auth.displayName')}</label>
              <input className="input" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
            </div>
          </div>
          <div className="field">
            <label>{t('auth.password')}</label>
            <input className="input" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
          </div>
          <label className="checkbox" style={{ marginBottom: 10 }}>
            <input type="checkbox" checked={form.isAdmin} onChange={(e) => setForm({ ...form, isAdmin: e.target.checked })} />
            {t('settings.admin')}
          </label>
          {error && <div className="alert">{error}</div>}
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn primary" onClick={() => void create()} disabled={!form.username || form.password.length < 8}>
              {t('common.add')}
            </button>
            <button className="btn" onClick={() => setForm(null)}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
    </>
  );
}

function GroupsSection() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const groups = useQuery({ queryKey: ['admin-groups'], queryFn: () => api.get<GroupDTO[]>('/api/admin/groups') });
  const users = useQuery({ queryKey: ['users'], queryFn: () => api.get<UserDTO[]>('/api/users') });
  const [editing, setEditing] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['admin-groups'] });
      void qc.invalidateQueries({ queryKey: ['groups'] });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  const create = async () => {
    const name = await promptDialog({ title: t('groups.add'), input: { label: t('groups.name') } });
    if (name?.trim()) void run(() => api.post('/api/admin/groups', { name: name.trim() }));
  };

  const userName = (id: string) => {
    const u = users.data?.find((x) => x.id === id);
    return u ? u.displayName || u.username : '?';
  };

  return (
    <>
      <h3>{t('groups.title')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('groups.desc')}
      </p>
      {groups.isLoading && <Spinner />}
      <div className="card-list">
        {groups.data?.map((g) => (
          <div key={g.id} className="card" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <UsersRound size={18} className="muted" />
              <div className="grow">
                <div className="title">{g.name}</div>
                <div className="sub">
                  {g.memberIds.length ? g.memberIds.map(userName).join(', ') : t('groups.noMembers')}
                </div>
              </div>
              <button className="btn small" onClick={() => setEditing(editing === g.id ? null : g.id)}>
                {t('groups.members')}
              </button>
              <button
                className="icon-btn"
                title={t('common.rename')}
                onClick={async () => {
                  const name = await promptDialog({ title: t('common.rename'), input: { label: t('groups.name'), value: g.name } });
                  if (name?.trim() && name.trim() !== g.name) void run(() => api.patch(`/api/admin/groups/${g.id}`, { name: name.trim() }));
                }}
              >
                <Pencil size={16} />
              </button>
              <button
                className="icon-btn"
                title={t('common.delete')}
                onClick={async () => {
                  const ok = await confirmDialog({
                    title: t('common.delete'),
                    message: t('groups.confirmDelete', { name: g.name }),
                    danger: true,
                    confirmLabel: t('common.delete'),
                  });
                  if (ok) void run(() => api.del(`/api/admin/groups/${g.id}`));
                }}
              >
                <Trash2 size={16} />
              </button>
            </div>
            {editing === g.id && (
              <div className="member-grid">
                {users.data?.map((u) => (
                  <label key={u.id} className="checkbox">
                    <input
                      type="checkbox"
                      checked={g.memberIds.includes(u.id)}
                      onChange={(e) => {
                        const next = e.target.checked ? [...g.memberIds, u.id] : g.memberIds.filter((x) => x !== u.id);
                        void run(() => api.put(`/api/admin/groups/${g.id}/members`, { memberIds: next }));
                      }}
                    />
                    {u.displayName || u.username} <span className="muted">({u.username})</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
      <button className="btn primary" style={{ marginTop: 12 }} onClick={() => void create()}>
        <Plus size={16} /> {t('groups.add')}
      </button>
    </>
  );
}

function AboutSection() {
  const { t } = useTranslation();
  const setup = useSetupStatus();
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, margin: '16px 0' }}>
        <img src="/icons/icon.svg" alt="" width={64} height={64} />
        <div>
          <h2 style={{ margin: 0 }}>Postwerk</h2>
          <div className="muted">
            {t('settings.version')} {setup.data?.version}
          </div>
        </div>
      </div>
      <p>{t('settings.aboutText')}</p>
      <ul className="muted">
        <li>IMAP4rev1/rev2 · IDLE · SMTP Submission</li>
        <li>JMAP Core (RFC 8620) · JMAP Mail (RFC 8621) · EventSource Push</li>
        <li>Exchange ActiveSync 14.1 / 16.x (MS-ASCMD, WBXML)</li>
        <li>Web Push (VAPID) · Progressive Web App</li>
      </ul>
    </>
  );
}
