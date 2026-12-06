import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Plus, Sparkles, Star, Trash2, Wand2 } from 'lucide-react';
import type { AccountDTO, AccountInput, AutoconfigResultDTO, IdentityDTO, ImapConfig, JmapConfig } from '@postwerk/shared';
import { api } from '../api/client';
import { accountUrl, keys } from '../api/hooks';
import { confirmDialog, toast } from '../store/ui';
import { Spinner } from './primitives';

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

export function AccountEditor({ account, onDone }: { account?: AccountDTO; onDone: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const isNew = !account;
  const [protocol, setProtocol] = useState<'imap' | 'jmap'>(account?.protocol ?? 'imap');
  const [name, setName] = useState(account?.name ?? '');
  const [email, setEmail] = useState(account?.email ?? '');
  const [imap, setImap] = useState<ImapConfig>(account?.protocol === 'imap' ? { ...defaultImap, ...(account.config as ImapConfig) } : defaultImap);
  const [jmap, setJmap] = useState<JmapConfig>(
    account?.protocol === 'jmap' ? (account.config as JmapConfig) : { sessionUrl: '', username: '', authType: 'basic' },
  );
  const [password, setPassword] = useState('');
  const [smtpPassword, setSmtpPassword] = useState('');
  const [busy, setBusy] = useState<'detect' | 'test' | 'save' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const input = (): AccountInput =>
    protocol === 'imap'
      ? {
          protocol,
          name: name || email,
          email,
          config: { ...imap, username: imap.username || email, smtpUsername: imap.smtpUsername || undefined },
          password: password || undefined,
          smtpPassword: smtpPassword || undefined,
        }
      : { protocol, name: name || email, email, config: { ...jmap, username: jmap.username || email }, password: password || undefined };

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
      if (r.jmap && !r.imap) setProtocol('jmap');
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
        void qc.invalidateQueries({ queryKey: ['messages', account.id] });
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

  const canSave = !!email && !!(password || account) && (protocol === 'jmap' ? !!jmap.sessionUrl : !!imap.imapHost && !!imap.smtpHost);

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
      </div>

      <div className="row">
        <div className="field">
          <label>{t('settings.email')}</label>
          <input className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} onBlur={() => isNew && !imap.imapHost && !jmap.sessionUrl && email.includes('@') && void detect(true)} autoFocus={isNew} />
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

      {account && <IdentityEditor account={account} />}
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
        signatureHtml: editing.signatureHtml ?? '',
        isDefault: editing.isDefault,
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
              <div className="sub">{i.email}</div>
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
            <label>{t('settings.signature')}</label>
            <textarea className="textarea" rows={5} value={editing.signatureHtml ?? ''} onChange={(e) => setEditing({ ...editing, signatureHtml: e.target.value })} placeholder="Viele Grüße<br>Max Mustermann" />
            <span className="hint">{t('settings.signatureHint')}</span>
          </div>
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
