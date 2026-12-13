import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, Sparkles, Star, Trash2, UsersRound, Wand2 } from 'lucide-react';
import { ACCOUNT_COLORS, htmlHasContent } from '@postwerk/shared';
import type {
  AccountDTO,
  AccountInput,
  AccountShareDTO,
  AutoReplyDTO,
  AutoconfigResultDTO,
  EasConfig,
  IdentityDTO,
  ImapConfig,
  JmapConfig,
  Protocol,
  SharePermission,
  SignatureDTO,
} from '@postwerk/shared';
import { api } from '../api/client';
import { accountUrl, invalidateMessages, keys, useAutoReply, useSaveAutoReply } from '../api/hooks';
import { hm, ymd } from '../lib/date';
import { confirmDialog, toast } from '../store/ui';
import { Spinner } from './primitives';
import { HtmlEditor } from './RichEditor';
import { RecipientInput } from './RecipientInput';

type Sec = ImapConfig['imapSecurity'];

const defaultImap: ImapConfig = {
  imapHost: '',
  imapPort: 993,
  imapSecurity: 'tls',
  smtpHost: '',
  smtpPort: 465,
  smtpSecurity: 'tls',
  username: '',
  smtpUsername: '',
  allowSelfSigned: false,
};

const defaultEas: EasConfig = { serverUrl: '', username: '', authType: 'basic', allowSelfSigned: false };

export function AccountEditor({ account, onDone }: { account?: AccountDTO; onDone: () => void }) {
  // Freigegebene Team-Postfächer verwaltet nur der Besitzer
  if (account && account.access !== 'owner') return <SharedAccountInfo account={account} onDone={onDone} />;
  return <OwnAccountEditor account={account} onDone={onDone} />;
}

function OwnAccountEditor({ account, onDone }: { account?: AccountDTO; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const isNew = !account;
  const [protocol, setProtocol] = useState<Protocol>(account?.protocol ?? 'imap');
  const [name, setName] = useState(account?.name ?? '');
  const [email, setEmail] = useState(account?.email ?? '');
  const [imap, setImap] = useState<ImapConfig>(account?.protocol === 'imap' ? { ...defaultImap, ...(account.config as ImapConfig) } : defaultImap);
  const [jmap, setJmap] = useState<JmapConfig>(
    account?.protocol === 'jmap' ? (account.config as JmapConfig) : { sessionUrl: '', username: '', authType: 'basic' },
  );
  const [eas, setEas] = useState<EasConfig>(account?.protocol === 'eas' ? { ...defaultEas, ...(account.config as EasConfig) } : defaultEas);
  // undefined = beim Anlegen automatisch vergeben
  const [color, setColor] = useState<string | undefined>(account?.color);
  const [password, setPassword] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [busy, setBusy] = useState<'detect' | 'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const input = (): AccountInput => {
    const base = { name: name || email, email, color, password: password || undefined };
    if (protocol === 'imap') {
      return {
        ...base,
        protocol,
        config: { ...imap, username: imap.username || email, smtpUsername: imap.smtpUsername || undefined },
        smtpPassword: smtpPassword || undefined,
      };
    }
    if (protocol === 'eas') return { ...base, protocol, config: { ...eas, username: eas.username || email } };
    return { ...base, protocol, config: { ...jmap, username: jmap.username || email } };
  };

  // auto=true: im Hintergrund nach Verlassen des E-Mail-Feldes. Dann nichts
  // überschreiben, was der Benutzer inzwischen selbst eingetragen hat.
  const detect = async (auto = false) => {
    if (!email.includes('@')) return;
    setBusy('detect');
    setError(null);
    setInfo(null);
    try {
      const r = await api.post<AutoconfigResultDTO>('/api/accounts/autoconfig', { email });
      const found = r.source.length > 0 && !r.source.includes('guess');
      if (auto && !found) return;
      if (r.jmap) setJmap((j) => (auto && j.sessionUrl ? j : { ...j, sessionUrl: r.jmap!.sessionUrl }));
      if (r.imap) setImap((c) => (auto && c.imapHost ? c : { ...c, ...r.imap, username: c.username || email }));
      if (r.eas) setEas((c) => (auto && c.serverUrl ? c : { ...c, serverUrl: r.eas!.serverUrl }));
      if (r.jmap && !r.imap) setProtocol('jmap');
      else if (r.eas && !r.imap && !r.jmap) setProtocol('eas');
      setInfo(found ? t('settings.detected', { src: r.source.join(', ') }) : t('settings.notDetected'));
      setName((n) => n || email);
    } catch (e) {
      if (!auto) setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const test = async () => {
    setBusy('test');
    setError(null);
    setInfo(null);
    try {
      await api.post(`/api/accounts/test${account ? `?accountId=${encodeURIComponent(account.id)}` : ''}`, input());
      setInfo(t('settings.testOk'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const save = async (skipVerify = false) => {
    setBusy('save');
    setError(null);
    try {
      const q = skipVerify ? '?skipVerify=1' : '';
      if (account) await api.put(`${accountUrl(account.id)}${q}`, input());
      else await api.post(`/api/accounts${q}`, input());
      await qc.invalidateQueries({ queryKey: keys.accounts });
      if (account) {
        void qc.invalidateQueries({ queryKey: keys.mailboxes(account.id) });
        invalidateMessages(qc, account.id);
      }
      toast(t('common.saved'));
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    if (!account) return;
    const ok = await confirmDialog({
      title: t('settings.deleteAccount'),
      message: t('settings.confirmDeleteAccount', { name: account.name }),
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    await api.del(accountUrl(account.id));
    await qc.invalidateQueries({ queryKey: keys.accounts });
    onDone();
  };

  const secSelect = (value: Sec, onChange: (v: Sec) => void) => (
    <select className="select" value={value} onChange={(e) => onChange(e.target.value as Sec)}>
      <option value="tls">{t('settings.secTls')}</option>
      <option value="starttls">{t('settings.secStarttls')}</option>
      <option value="none">{t('settings.secNone')}</option>
    </select>
  );

  const serverOk = protocol === 'jmap' ? !!jmap.sessionUrl : protocol === 'eas' ? !!eas.serverUrl : !!imap.imapHost && !!imap.smtpHost;
  const canSave = !!email && !!(password || account) && serverOk;

  return (
    <div>
      <h3>{isNew ? t('nav.addAccount') : account.name}</h3>

      <div className="proto-choice">
        <button type="button" className={protocol === 'imap' ? 'active' : ''} onClick={() => setProtocol('imap')}>
          <strong>IMAP / SMTP</strong>
          <small>{t('settings.imapDesc')}</small>
        </button>
        <button type="button" className={protocol === 'jmap' ? 'active' : ''} onClick={() => setProtocol('jmap')}>
          <strong>
            JMAP <Sparkles size={13} style={{ verticalAlign: -1, color: 'var(--accent)' }} />
          </strong>
          <small>{t('settings.jmapDesc')}</small>
        </button>
        <button type="button" className={protocol === 'eas' ? 'active' : ''} onClick={() => setProtocol('eas')}>
          <strong>{t('eas.protocol')}</strong>
          <small>{t('eas.protocolDesc')}</small>
        </button>
      </div>

      <div className="row">
        <div className="field">
          <label>{t('settings.email')}</label>
          <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} onBlur={() => isNew && !imap.imapHost && !jmap.sessionUrl && !eas.serverUrl && email.includes('@') && void detect(true)} autoFocus={isNew} />
        </div>
        <div className="field" style={{ flex: '0 0 auto' }}>
          <button className="btn" onClick={() => void detect()} disabled={!email.includes('@') || busy !== null}>
            {busy === 'detect' ? <Spinner /> : <Wand2 size={16} />} {t('settings.detect')}
          </button>
        </div>
      </div>
      <div className="field">
        <label>{t('settings.accountName')}</label>
        <input className="input" value={name} placeholder={email} onChange={(e) => setName(e.target.value)} />
      </div>
      <div className="field">
        <label>{t('settings.color')}</label>
        <AccountColorPicker accountId={account?.id} value={color} onChange={setColor} />
      </div>

      {protocol === 'imap' ? (
        <>
          <div className="field-label" style={{ margin: '12px 0 6px' }}>
            {t('settings.incoming')}
          </div>
          <div className="row">
            <div className="field">
              <label>{t('settings.host')}</label>
              <input className="input" value={imap.imapHost} onChange={(e) => setImap({ ...imap, imapHost: e.target.value })} placeholder="imap.example.com" />
            </div>
            <div className="field narrow">
              <label>{t('settings.port')}</label>
              <input className="input" type="number" value={imap.imapPort} onChange={(e) => setImap({ ...imap, imapPort: Number(e.target.value) })} />
            </div>
            <div className="field" style={{ flex: '0 0 150px' }}>
              <label>{t('settings.encryption')}</label>
              {secSelect(imap.imapSecurity, (v) => setImap({ ...imap, imapSecurity: v, imapPort: v === 'tls' ? 993 : 143 }))}
            </div>
          </div>
          <div className="row">
            <div className="field">
              <label>{t('settings.loginUser')}</label>
              <input className="input" value={imap.username} placeholder={email} onChange={(e) => setImap({ ...imap, username: e.target.value })} autoComplete="off" />
            </div>
            <div className="field">
              <label>{t('auth.password')}</label>
              <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder={account ? '••••••••' : ''} />
              {account && <span className="hint">{t('settings.passwordKeep')}</span>}
            </div>
          </div>

          <div className="field-label" style={{ margin: '12px 0 6px' }}>
            {t('settings.outgoing')}
          </div>
          <div className="row">
            <div className="field">
              <label>{t('settings.host')}</label>
              <input className="input" value={imap.smtpHost} onChange={(e) => setImap({ ...imap, smtpHost: e.target.value })} placeholder="smtp.example.com" />
            </div>
            <div className="field narrow">
              <label>{t('settings.port')}</label>
              <input className="input" type="number" value={imap.smtpPort} onChange={(e) => setImap({ ...imap, smtpPort: Number(e.target.value) })} />
            </div>
            <div className="field" style={{ flex: '0 0 150px' }}>
              <label>{t('settings.encryption')}</label>
              {secSelect(imap.smtpSecurity, (v) => setImap({ ...imap, smtpSecurity: v, smtpPort: v === 'tls' ? 465 : v === 'starttls' ? 587 : 25 }))}
            </div>
          </div>
          <div className="row">
            <div className="field">
              <label>
                {t('settings.smtpUser')} <span className="muted">({t('common.optional')})</span>
              </label>
              <input className="input" value={imap.smtpUsername ?? ''} onChange={(e) => setImap({ ...imap, smtpUsername: e.target.value })} placeholder={t('settings.smtpUserHint')} />
            </div>
            <div className="field">
              <label>
                {t('settings.smtpPassword')} <span className="muted">({t('common.optional')})</span>
              </label>
              <input className="input" type="password" value={smtpPassword} onChange={(e) => setSmtpPassword(e.target.value)} autoComplete="new-password" />
            </div>
          </div>
          <label className="checkbox" style={{ marginBottom: 12 }}>
            <input type="checkbox" checked={!!imap.allowSelfSigned} onChange={(e) => setImap({ ...imap, allowSelfSigned: e.target.checked })} />
            {t('settings.allowSelfSigned')}
          </label>
        </>
      ) : protocol === 'eas' ? (
        <>
          <div className="field">
            <label>{t('eas.server')}</label>
            <input className="input" value={eas.serverUrl} onChange={(e) => setEas({ ...eas, serverUrl: e.target.value })} placeholder="mail.example.com" />
            <span className="hint">{t('eas.serverHint')}</span>
          </div>
          <div className="field">
            <label>{t('eas.authType')}</label>
            <div className="segmented">
              <button type="button" className={eas.authType === 'basic' ? 'active' : ''} onClick={() => setEas({ ...eas, authType: 'basic' })}>
                {t('eas.basic')}
              </button>
              <button type="button" className={eas.authType === 'bearer' ? 'active' : ''} onClick={() => setEas({ ...eas, authType: 'bearer' })}>
                {t('eas.bearer')}
              </button>
            </div>
          </div>
          <div className="row">
            <div className="field">
              <label>{t('eas.username')}</label>
              <input className="input" value={eas.username} placeholder={email} onChange={(e) => setEas({ ...eas, username: e.target.value })} autoComplete="off" />
              <span className="hint">{t('eas.usernameHint')}</span>
            </div>
            <div className="field">
              <label>{eas.authType === 'basic' ? t('auth.password') : t('eas.token')}</label>
              <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder={account ? '••••••••' : ''} />
              {account && <span className="hint">{t('settings.passwordKeep')}</span>}
            </div>
          </div>
          <label className="checkbox" style={{ marginBottom: 12 }}>
            <input type="checkbox" checked={!!eas.allowSelfSigned} onChange={(e) => setEas({ ...eas, allowSelfSigned: e.target.checked })} />
            {t('settings.allowSelfSigned')}
          </label>
        </>
      ) : (
        <>
          <div className="field">
            <label>{t('settings.sessionUrl')}</label>
            <input className="input" value={jmap.sessionUrl} onChange={(e) => setJmap({ ...jmap, sessionUrl: e.target.value })} placeholder="https://mail.example.com/.well-known/jmap" />
            <span className="hint">{t('settings.sessionUrlHint')}</span>
          </div>
          <div className="field">
            <label>{t('settings.authType')}</label>
            <div className="segmented">
              <button type="button" className={jmap.authType === 'basic' ? 'active' : ''} onClick={() => setJmap({ ...jmap, authType: 'basic' })}>
                {t('settings.authBasic')}
              </button>
              <button type="button" className={jmap.authType === 'bearer' ? 'active' : ''} onClick={() => setJmap({ ...jmap, authType: 'bearer' })}>
                {t('settings.authBearer')}
              </button>
            </div>
          </div>
          <div className="row">
            {jmap.authType === 'basic' && (
              <div className="field">
                <label>{t('settings.loginUser')}</label>
                <input className="input" value={jmap.username} placeholder={email} onChange={(e) => setJmap({ ...jmap, username: e.target.value })} autoComplete="off" />
              </div>
            )}
            <div className="field">
              <label>{jmap.authType === 'basic' ? t('auth.password') : t('settings.token')}</label>
              <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder={account ? '••••••••' : ''} />
              {account && <span className="hint">{t('settings.passwordKeep')}</span>}
            </div>
          </div>
        </>
      )}

      {error && <div className="alert">{error}</div>}
      {info && (
        <div className="alert info">
          <CheckCircle2 size={16} style={{ color: 'var(--success)', flex: 'none' }} /> {info}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <button className="btn primary" onClick={() => void save()} disabled={!canSave || busy !== null}>
          {busy === 'save' && <Spinner />} {t('settings.saveAccount')}
        </button>
        <button className="btn" onClick={() => void test()} disabled={!canSave || busy !== null}>
          {busy === 'test' && <Spinner />} {t('settings.test')}
        </button>
        <button className="btn ghost" onClick={onDone}>
          {t('common.cancel')}
        </button>
        <span style={{ flex: 1 }} />
        {account && (
          <button className="btn danger" onClick={() => void remove()}>
            <Trash2 size={16} /> {t('settings.deleteAccount')}
          </button>
        )}
      </div>
      {error && canSave && (
        <p className="muted" style={{ fontSize: 12 }}>
          <button className="btn ghost small" onClick={() => void save(true)}>
            Trotzdem speichern (ohne Verbindungstest)
          </button>
        </p>
      )}

      {account && <AutoReplySection account={account} />}
      {account && <SignatureEditor account={account} />}
      {account && <IdentityEditor account={account} />}
      {account && <ShareEditor account={account} />}
    </div>
  );
}

/** Ansicht für Mitglieder eines Team-Postfachs: nur Information, keine Bearbeitung */
function SharedAccountInfo({ account, onDone }: { account: AccountDTO; onDone: () => void }) {
  const { t } = useTranslation();
  return (
    <div>
      <h3>{account.name}</h3>
      <div className="alert info">
        <UsersRound size={16} style={{ flex: 'none' }} />
        {t('share.managedBy', {
          name: account.owner?.displayName,
          access: t(account.access === 'full' ? 'share.full' : 'share.read'),
        })}
      </div>
      <p className="muted">
        {account.email}
        <br />
        {t(account.access === 'full' ? 'share.fullDesc' : 'share.readDesc')}
      </p>
      {account.access === 'full' && (
        <>
          <h3>{t('settings.identities')}</h3>
          <div className="card-list">
            {account.identities.map((i) => (
              <div key={i.id} className="card">
                {i.isDefault && <Star size={16} style={{ color: 'var(--highlight)' }} fill="currentColor" />}
                <div className="grow">
                  <div className="title">{i.name || i.email}</div>
                  <div className="sub">{i.email}</div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
      <button className="btn" style={{ marginTop: 16 }} onClick={onDone}>
        {t('common.back')}
      </button>
    </div>
  );
}

/** Freigabe eines eigenen Postfachs an Gruppen (Team-Postfach) */
function ShareEditor({ account }: { account: AccountDTO }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const groups = useQuery({
    queryKey: ['groups'],
    queryFn: () => api.get<{ id: string; name: string; memberCount: number }[]>('/api/groups'),
  });
  const [busy, setBusy] = useState(false);
  const shares = account.shares ?? [];

  const write = async (next: AccountShareDTO[]) => {
    setBusy(true);
    try {
      await api.put(`${accountUrl(account.id)}/shares`, { shares: next.map(({ groupId, permission }) => ({ groupId, permission })) });
      await qc.invalidateQueries({ queryKey: keys.accounts });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const available = (groups.data ?? []).filter((g) => !shares.some((s) => s.groupId === g.id));

  return (
    <div style={{ marginTop: 24 }}>
      <h3>{t('share.title')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('share.desc')}
      </p>
      {shares.length === 0 && <p className="muted">{t('share.none')}</p>}
      <div className="card-list">
        {shares.map((s) => (
          <div key={s.groupId} className="card">
            <UsersRound size={18} className="muted" />
            <div className="grow">
              <div className="title">{s.groupName}</div>
              <div className="sub">{t(s.permission === 'full' ? 'share.fullDesc' : 'share.readDesc')}</div>
            </div>
            <select
              className="select"
              style={{ width: 'auto' }}
              value={s.permission}
              disabled={busy}
              onChange={(e) =>
                void write(shares.map((x) => (x.groupId === s.groupId ? { ...x, permission: e.target.value as SharePermission } : x)))
              }
            >
              <option value="read">{t('share.read')}</option>
              <option value="full">{t('share.full')}</option>
            </select>
            <button className="icon-btn" title={t('common.delete')} disabled={busy} onClick={() => void write(shares.filter((x) => x.groupId !== s.groupId))}>
              <Trash2 size={16} />
            </button>
          </div>
        ))}
      </div>
      {groups.data && groups.data.length === 0 && <p className="muted">{t('share.noGroups')}</p>}
      {available.length > 0 && (
        <select
          className="select"
          style={{ marginTop: 8, width: 'auto' }}
          value=""
          disabled={busy}
          onChange={(e) => {
            const g = available.find((x) => x.id === e.target.value);
            if (g) void write([...shares, { groupId: g.id, groupName: g.name, permission: 'read' }]);
          }}
        >
          <option value="">+ {t('share.addGroup')}</option>
          {available.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name} ({g.memberCount})
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

/** Abwesenheitsassistent: Postwerk antwortet selbst, auch ohne geöffneten Browser */
function AutoReplySection({ account }: { account: AccountDTO }) {
  const { t } = useTranslation();
  const { data, error, isFetchedAfterMount } = useAutoReply(account.id);
  return (
    <div style={{ marginTop: 24 }}>
      <h3>{t('autoReply.title')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('autoReply.desc')}
      </p>
      {/* Formular erst mit frischen Daten aufbauen, danach gehört der Inhalt dem Benutzer */}
      {data && isFetchedAfterMount ? <AutoReplyForm account={account} data={data} /> : error ? <div className="alert">{error.message}</div> : <Spinner />}
    </div>
  );
}

const toLocalInput = (iso: string | null) => (iso ? `${ymd(new Date(iso))}T${hm(new Date(iso))}` : '');
const fromLocalInput = (v: string) => (v ? new Date(v).toISOString() : null);

function AutoReplyForm({ account, data }: { account: AccountDTO; data: AutoReplyDTO }) {
  const { t } = useTranslation();
  const save = useSaveAutoReply(account.id);
  const [enabled, setEnabled] = useState(data.enabled);
  const [startsAt, setStartsAt] = useState(toLocalInput(data.startsAt));
  const [endsAt, setEndsAt] = useState(toLocalInput(data.endsAt));
  const [subject, setSubject] = useState(data.subject);
  const [html, setHtml] = useState(data.html);

  // z. B. über die Hinweisleiste oder in einem anderen Fenster ausgeschaltet
  useEffect(() => setEnabled(data.enabled), [data.enabled]);

  const badRange = !!startsAt && !!endsAt && endsAt <= startsAt;
  const state = !data.enabled
    ? null
    : data.active
      ? t('autoReply.stateActive', { count: data.repliedCount })
      : data.endsAt && new Date(data.endsAt) <= new Date()
        ? t('autoReply.stateEnded', { count: data.repliedCount })
        : t('autoReply.statePlanned');

  const submit = () =>
    save.mutate(
      { enabled, startsAt: fromLocalInput(startsAt), endsAt: fromLocalInput(endsAt), subject, html },
      { onSuccess: () => toast(t('common.saved')), onError: (e) => toast(e.message, { kind: 'error' }) },
    );

  return (
    <div className="card" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
      {state && <div className="alert info">{state}</div>}
      <label className="checkbox" style={{ marginBottom: 10 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t('autoReply.enable')}
      </label>
      <div className="row">
        <div className="field">
          <label htmlFor="autoreply-start">
            {t('autoReply.start')} <span className="muted">({t('common.optional')})</span>
          </label>
          <input id="autoreply-start" className="input" type="datetime-local" value={startsAt} onChange={(e) => setStartsAt(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="autoreply-end">
            {t('autoReply.end')} <span className="muted">({t('common.optional')})</span>
          </label>
          <input id="autoreply-end" className="input" type="datetime-local" value={endsAt} min={startsAt} onChange={(e) => setEndsAt(e.target.value)} />
          {badRange && <span className="hint">{t('autoReply.badRange')}</span>}
        </div>
      </div>
      <div className="field">
        <label htmlFor="autoreply-subject">
          {t('autoReply.subject')} <span className="muted">({t('common.optional')})</span>
        </label>
        <input
          id="autoreply-subject"
          className="input"
          value={subject}
          maxLength={200}
          placeholder={t('autoReply.subjectPlaceholder')}
          onChange={(e) => setSubject(e.target.value)}
        />
      </div>
      <div className="field">
        <label>{t('autoReply.text')}</label>
        <HtmlEditor placeholder={t('autoReply.textPlaceholder')} value={html} onChange={setHtml} />
        <span className="hint">{t('autoReply.hint')}</span>
      </div>
      <div>
        <button className="btn primary" onClick={submit} disabled={save.isPending || badRange || (enabled && !htmlHasContent(html))}>
          {save.isPending && <Spinner />} {t('common.save')}
        </button>
      </div>
    </div>
  );
}

/** Signaturen des Postfachs; eine davon ist beim Verfassen vorausgewählt */
function SignatureEditor({ account }: { account: AccountDTO }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Partial<SignatureDTO> | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `${accountUrl(account.id)}/signatures`;

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      const body = { name: editing.name ?? '', html: editing.html ?? '', isDefault: !!editing.isDefault };
      if (editing.id) await api.put(`${url}/${editing.id}`, body);
      else await api.post(url, body);
      await qc.invalidateQueries({ queryKey: keys.accounts });
      setEditing(null);
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (s: SignatureDTO) => {
    const ok = await confirmDialog({
      title: t('common.delete'),
      message: t('settings.deleteSignatureConfirm', { name: s.name }),
      danger: true,
      confirmLabel: t('common.delete'),
    });
    if (!ok) return;
    try {
      await api.del(`${url}/${s.id}`);
      if (editing?.id === s.id) setEditing(null);
      await qc.invalidateQueries({ queryKey: keys.accounts });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  return (
    <div style={{ marginTop: 24 }}>
      <h3>{t('settings.signatures')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('settings.signaturesDesc')}
      </p>
      <div className="card-list">
        {account.signatures.map((s) => (
          <div key={s.id} className="card">
            {s.isDefault && <Star size={16} style={{ color: 'var(--highlight)' }} fill="currentColor" />}
            <div className="grow">
              <div className="title">{s.name}</div>
              {s.isDefault && <div className="sub">{t('settings.defaultSignature')}</div>}
            </div>
            <button className="btn small" onClick={() => setEditing(s)}>
              {t('common.edit')}
            </button>
            <button className="icon-btn" onClick={() => void remove(s)} title={t('common.delete')} aria-label={t('common.delete')}>
              <Trash2 size={16} />
            </button>
          </div>
        ))}
      </div>
      {!editing && (
        <button
          className="btn ghost"
          style={{ marginTop: 8 }}
          onClick={() => setEditing({ isDefault: !account.signatures.length })}
        >
          <Plus size={16} /> {t('settings.addSignature')}
        </button>
      )}
      {editing && (
        <div className="card" style={{ flexDirection: 'column', alignItems: 'stretch', marginTop: 10 }}>
          <div className="field">
            <label>{t('settings.signatureName')}</label>
            <input
              className="input"
              value={editing.name ?? ''}
              maxLength={100}
              placeholder={t('settings.signatureNamePlaceholder')}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            />
          </div>
          <div className="field">
            <label>{t('settings.signature')}</label>
            {/* key: beim Wechsel der Signatur den Editor neu aufbauen */}
            <HtmlEditor
              key={editing.id ?? 'new'}
              placeholder={t('settings.signaturePlaceholder')}
              value={editing.html ?? ''}
              onChange={(html) => setEditing((cur) => (cur ? { ...cur, html } : cur))}
            />
          </div>
          <label className="checkbox" style={{ marginBottom: 10 }}>
            <input
              type="checkbox"
              checked={!!editing.isDefault}
              // Die erste Signatur ist immer Standard
              disabled={!editing.id && !account.signatures.length}
              onChange={(e) => setEditing({ ...editing, isDefault: e.target.checked })}
            />
            {t('settings.useAsDefaultSignature')}
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              className="btn primary"
              onClick={() => void save()}
              disabled={busy || !editing.name?.trim() || !editing.html?.trim()}
            >
              {t('common.save')}
            </button>
            <button className="btn" onClick={() => setEditing(null)}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function IdentityEditor({ account }: { account: AccountDTO }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Partial<IdentityDTO> | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!editing) return;
    setBusy(true);
    try {
      const body = {
        name: editing.name ?? '',
        email: editing.email ?? account.email,
        signatureId: editing.signatureId ?? null,
        isDefault: editing.isDefault,
        replyTo: editing.replyTo ?? [],
      };
      if (editing.id) await api.put(`${accountUrl(account.id)}/identities/${editing.id}`, body);
      else await api.post(`${accountUrl(account.id)}/identities`, body);
      await qc.invalidateQueries({ queryKey: keys.accounts });
      setEditing(null);
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await api.del(`${accountUrl(account.id)}/identities/${id}`);
      await qc.invalidateQueries({ queryKey: keys.accounts });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  return (
    <div style={{ marginTop: 24 }}>
      <h3>{t('settings.identities')}</h3>
      <div className="card-list">
        {account.identities.map((i) => (
          <div key={i.id} className="card">
            {i.isDefault && <Star size={16} style={{ color: 'var(--highlight)' }} fill="currentColor" />}
            <div className="grow">
              <div className="title">{i.name || i.email}</div>
              <div className="sub">
                {i.email}
                {i.replyTo.length > 0 && ` · ${t('settings.replyTo')}: ${i.replyTo.map((a) => a.address).join(', ')}`}
              </div>
            </div>
            <button className="btn small" onClick={() => setEditing(i)}>
              {t('common.edit')}
            </button>
            {account.identities.length > 1 && (
              <button className="icon-btn" onClick={() => void remove(i.id)} title={t('common.delete')}>
                <Trash2 size={16} />
              </button>
            )}
          </div>
        ))}
      </div>
      {!editing && (
        <button className="btn ghost" style={{ marginTop: 8 }} onClick={() => setEditing({ email: account.email, name: account.name })}>
          <Plus size={16} /> {t('settings.addIdentity')}
        </button>
      )}
      {editing && (
        <div className="card" style={{ flexDirection: 'column', alignItems: 'stretch', marginTop: 10 }}>
          <div className="row">
            <div className="field">
              <label>{t('settings.identityName')}</label>
              <input className="input" value={editing.name ?? ''} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
            </div>
            <div className="field">
              <label>{t('settings.email')}</label>
              <input className="input" value={editing.email ?? ''} onChange={(e) => setEditing({ ...editing, email: e.target.value })} />
            </div>
          </div>
          <div className="field">
            <label>{t('settings.replyTo')}</label>
            <div className="input-like">
              <RecipientInput
                label={t('settings.replyTo')}
                value={editing.replyTo ?? []}
                onChange={(replyTo) => setEditing((cur) => (cur ? { ...cur, replyTo } : cur))}
              />
            </div>
            <span className="hint">{t('settings.replyToHint')}</span>
          </div>
          {account.signatures.length > 0 && (
            <div className="field">
              <label>{t('settings.signature')}</label>
              <select
                className="select"
                value={editing.signatureId ?? ''}
                onChange={(e) => setEditing({ ...editing, signatureId: e.target.value || null })}
              >
                <option value="">
                  {t('settings.accountDefaultSignature', {
                    name: account.signatures.find((s) => s.isDefault)?.name ?? t('settings.noSignature'),
                  })}
                </option>
                {account.signatures.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <label className="checkbox" style={{ marginBottom: 10 }}>
            <input type="checkbox" checked={!!editing.isDefault} onChange={(e) => setEditing({ ...editing, isDefault: e.target.checked })} />
            {t('settings.defaultIdentity')}
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn primary" onClick={() => void save()} disabled={busy}>
              {t('common.save')}
            </button>
            <button className="btn" onClick={() => setEditing(null)}>
              {t('common.cancel')}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Farbauswahl für ein Postfach. Bei bestehenden Postfächern wird sofort gespeichert
 * (ohne Verbindungstest), beim Anlegen nur der lokale Wert gesetzt.
 */
function AccountColorPicker({ accountId, value, onChange }: { accountId?: string; value?: string; onChange: (c: string) => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const save = async (c: string) => {
    if (!accountId) return;
    try {
      await api.patch(`${accountUrl(accountId)}/color`, { color: c });
      await qc.invalidateQueries({ queryKey: keys.accounts });
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };
  const pick = (c: string, debounce = false) => {
    onChange(c);
    clearTimeout(timer.current);
    // Der native Farbwähler feuert beim Ziehen laufend – erst nach einer Pause speichern
    if (debounce) timer.current = setTimeout(() => void save(c), 400);
    else void save(c);
  };

  const current = value?.toLowerCase();
  const custom = !!current && !ACCOUNT_COLORS.some((c) => c.toLowerCase() === current);
  return (
    <div className="swatches">
      {ACCOUNT_COLORS.map((c) => (
        <button
          key={c}
          type="button"
          className={`swatch${current === c.toLowerCase() ? ' active' : ''}`}
          style={{ background: c }}
          aria-label={c}
          aria-pressed={current === c.toLowerCase()}
          onClick={() => pick(c)}
        />
      ))}
      <label
        className={`swatch${custom ? ' active' : ''}`}
        style={{ background: custom ? value : 'conic-gradient(red, yellow, lime, aqua, blue, magenta, red)', position: 'relative' }}
        title={t('settings.customColor')}
      >
        <input
          type="color"
          value={value ?? ACCOUNT_COLORS[0]}
          aria-label={t('settings.customColor')}
          onChange={(e) => pick(e.target.value, true)}
          style={{ opacity: 0, position: 'absolute', inset: 0, cursor: 'pointer' }}
        />
      </label>
    </div>
  );
}
