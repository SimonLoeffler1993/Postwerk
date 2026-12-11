import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarDays, ChevronRight, Cloud, Plus, RefreshCw, Trash2 } from 'lucide-react';
import type { DavAccountDTO, PimSettings } from '@postwerk/shared';
import { useAddressbooks, useCalendars, useDavAccountDelete, useDavAccountRediscover, useDavAccountSave, usePim, usePimSettings } from '../api/hooks';
import { confirmDialog, toast, useUi } from '../store/ui';
import { Spinner } from './primitives';

/** Einstellungen → Kalender & Kontakte: Quellen (Nextcloud, CalDAV/CardDAV-Konten) und Vorgaben */
export function PimSection() {
  const { t } = useTranslation();
  const { data: pim, isLoading } = usePim();
  const [editing, setEditing] = useState<DavAccountDTO | 'new' | null>(null);
  if (isLoading || !pim) return <Spinner />;

  if (editing) {
    return <DavAccountForm key={editing === 'new' ? 'new' : editing.id} account={editing === 'new' ? undefined : editing} onDone={() => setEditing(null)} />;
  }

  return (
    <>
      <h3>{t('pim.title')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('pim.intro')}
      </p>

      <h4>{t('pim.sources')}</h4>
      <div className="card-list">
        <button className="card" style={{ cursor: 'pointer', textAlign: 'left' }} onClick={() => useUi.getState().openSettings('nextcloud')}>
          <Cloud size={20} className="muted" />
          <div className="grow">
            <div className="title">Nextcloud</div>
            <div className="sub">{pim.nextcloud ? t('pim.nextcloudConnected') : t('pim.nextcloudNotConnected')}</div>
          </div>
          <ChevronRight size={18} className="muted" />
        </button>
        {pim.accounts.map((a) => (
          <button key={a.id} className="card" style={{ cursor: 'pointer', textAlign: 'left' }} onClick={() => setEditing(a)}>
            <CalendarDays size={20} className="muted" />
            <div className="grow">
              <div className="title">{a.name}</div>
              <div className="sub">
                {a.serverUrl.replace(/^https?:\/\//, '')} · {a.username}
                {' · '}
                {[a.hasCalendars && t('pim.hasCalendars'), a.hasContacts && t('pim.hasContacts')].filter(Boolean).join(', ')}
              </div>
            </div>
            <ChevronRight size={18} className="muted" />
          </button>
        ))}
      </div>
      <button className="btn primary" style={{ marginTop: 12 }} onClick={() => setEditing('new')}>
        <Plus size={16} /> {t('pim.addAccount')}
      </button>

      {pim.available && <PimDefaults settings={pim.settings} calendars={pim.calendars} contacts={pim.contacts} />}
    </>
  );
}

/* --------------------------- CalDAV-/CardDAV-Konto --------------------------- */

function DavAccountForm({ account, onDone }: { account?: DavAccountDTO; onDone: () => void }) {
  const { t } = useTranslation();
  const save = useDavAccountSave();
  const rediscover = useDavAccountRediscover();
  const remove = useDavAccountDelete();
  const [form, setForm] = useState({
    name: account?.name ?? '',
    serverUrl: account?.serverUrl ?? '',
    username: account?.username ?? '',
    password: '',
    allowSelfSigned: account?.allowSelfSigned ?? false,
  });
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  const valid = form.name.trim() && form.serverUrl.trim() && form.username.trim() && (account || form.password);

  const submit = async () => {
    setError(null);
    let serverUrl = form.serverUrl.trim();
    if (!/^https?:\/\//i.test(serverUrl)) serverUrl = `https://${serverUrl}`;
    try {
      const res = await save.mutateAsync({ ...form, serverUrl, id: account?.id });
      const found = [res.hasCalendars && t('pim.hasCalendars'), res.hasContacts && t('pim.hasContacts')].filter(Boolean).join(', ');
      toast(t('pim.accountSaved', { found }));
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const del = async () => {
    if (!account) return;
    const ok = await confirmDialog({ title: t('pim.removeAccount'), message: t('pim.removeConfirm', { name: account.name }), danger: true, confirmLabel: t('pim.removeAccount') });
    if (!ok) return;
    remove.mutate(account.id, { onSuccess: onDone, onError: (e) => toast((e as Error).message, { kind: 'error' }) });
  };

  return (
    <>
      <h3>{account ? account.name : t('pim.addAccount')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('pim.accountHint')}
      </p>
      <div className="settings-section" style={{ maxWidth: 460 }}>
        <div className="field">
          <label htmlFor="dav-name">{t('pim.accountName')}</label>
          <input id="dav-name" className="input" placeholder="Radicale" value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="dav-url">{t('pim.serverUrl')}</label>
          <input
            id="dav-url"
            className="input"
            type="url"
            inputMode="url"
            placeholder="https://dav.example.com"
            value={form.serverUrl}
            onChange={(e) => set({ serverUrl: e.target.value })}
          />
          <span className="hint">{t('pim.serverUrlHint')}</span>
        </div>
        <div className="field">
          <label htmlFor="dav-user">{t('pim.username')}</label>
          <input id="dav-user" className="input" autoComplete="off" value={form.username} onChange={(e) => set({ username: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="dav-pw">{t('pim.password')}</label>
          <input
            id="dav-pw"
            className="input"
            type="password"
            autoComplete="new-password"
            placeholder={account ? t('pim.passwordKeep') : ''}
            value={form.password}
            onChange={(e) => set({ password: e.target.value })}
            onKeyDown={(e) => e.key === 'Enter' && valid && void submit()}
          />
          <span className="hint">{t('pim.passwordHint')}</span>
        </div>
        <label className="settings-row switch">
          <div>{t('settings.allowSelfSigned')}</div>
          <input type="checkbox" checked={form.allowSelfSigned} onChange={(e) => set({ allowSelfSigned: e.target.checked })} />
        </label>
        {error && <div className="alert">{error}</div>}
        <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <button className="btn primary" disabled={!valid || save.isPending} onClick={() => void submit()}>
            {save.isPending && <Spinner />} {account ? t('common.save') : t('pim.connect')}
          </button>
          <button className="btn" onClick={onDone}>
            {t('common.cancel')}
          </button>
          {account && (
            <>
              <button
                className="btn"
                disabled={rediscover.isPending}
                onClick={() =>
                  rediscover.mutate(account.id, {
                    onSuccess: () => toast(t('pim.rediscovered')),
                    onError: (e) => toast((e as Error).message, { kind: 'error' }),
                  })
                }
              >
                {rediscover.isPending ? <Spinner /> : <RefreshCw size={16} />} {t('pim.rediscover')}
              </button>
              <button className="btn danger" onClick={() => void del()}>
                <Trash2 size={16} /> {t('pim.removeAccount')}
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}

/* ------------------------------- Vorgaben ------------------------------- */

/** Standardkalender, -adressbuch und -erinnerung (sofort gespeichert) */
function PimDefaults({ settings: pim, calendars: hasCals, contacts: hasBooks }: { settings: PimSettings; calendars: boolean; contacts: boolean }) {
  const { t } = useTranslation();
  const calendars = useCalendars(hasCals);
  const books = useAddressbooks(hasBooks);
  const save = usePimSettings();
  const reminders = [0, 5, 10, 15, 30, 60, 1440];
  const label = (n: number) =>
    n === 0 ? t('calendar.reminderAtStart') : n % 1440 === 0 ? t('calendar.reminderDays', { n: n / 1440 }) : n % 60 === 0 ? t('calendar.reminderHours', { n: n / 60 }) : t('calendar.reminderMinutes', { n });
  const change = (patch: Partial<PimSettings>) =>
    save.mutate(patch, { onSuccess: () => toast(t('nextcloud.saved')), onError: (e) => toast((e as Error).message, { kind: 'error' }) });
  // bei mehreren Quellen den Namen der Quelle anzeigen
  const multi = (list?: { source: string }[]) => new Set(list?.map((x) => x.source)).size > 1;

  return (
    <>
      <h4 style={{ marginTop: 28 }}>{t('pim.defaults')}</h4>
      <div className="settings-section" style={{ maxWidth: 520 }}>
        {hasCals && (
          <div className="field">
            <label htmlFor="pim-cal">{t('nextcloud.defaultCalendar')}</label>
            <select id="pim-cal" className="select" value={pim.defaultCalendar ?? ''} onChange={(e) => change({ defaultCalendar: e.target.value || null })}>
              <option value="">{t('nextcloud.automatic')}</option>
              {calendars.data
                ?.filter((c) => !c.readOnly)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {multi(calendars.data) ? `${c.name} (${c.source})` : c.name}
                  </option>
                ))}
            </select>
          </div>
        )}
        {hasBooks && (
          <div className="field">
            <label htmlFor="pim-book">{t('nextcloud.defaultAddressbook')}</label>
            <select id="pim-book" className="select" value={pim.defaultAddressbook ?? ''} onChange={(e) => change({ defaultAddressbook: e.target.value || null })}>
              <option value="">{t('nextcloud.automatic')}</option>
              {books.data
                ?.filter((b) => !b.readOnly)
                .map((b) => (
                  <option key={b.id} value={b.id}>
                    {multi(books.data) ? `${b.name} (${b.source})` : b.name}
                  </option>
                ))}
            </select>
          </div>
        )}
        {hasCals && (
          <div className="field">
            <label htmlFor="pim-rem">{t('nextcloud.defaultReminder')}</label>
            <select
              id="pim-rem"
              className="select"
              value={pim.defaultReminder ?? ''}
              onChange={(e) => change({ defaultReminder: e.target.value === '' ? null : Number(e.target.value) })}
            >
              <option value="">{t('calendar.reminderNone')}</option>
              {[...new Set([...reminders, ...(pim.defaultReminder !== null ? [pim.defaultReminder] : [])])]
                .sort((a, b) => a - b)
                .map((n) => (
                  <option key={n} value={n}>
                    {label(n)}
                  </option>
                ))}
            </select>
          </div>
        )}
        {(calendars.error || books.error) && <div className="alert">{((calendars.error ?? books.error) as Error).message}</div>}
      </div>
    </>
  );
}
