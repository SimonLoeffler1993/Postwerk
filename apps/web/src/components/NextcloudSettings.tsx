import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { Cloud, ExternalLink, Unlink } from 'lucide-react';
import type { CloudShareSettings, NextcloudPolicyDTO, NextcloudSettings as Settings } from '@postwerk/shared';
import {
  keys,
  pollNextcloudLogin,
  useNextcloud,
  useNextcloudConnect,
  useNextcloudDisconnect,
  useNextcloudSettings,
} from '../api/hooks';
import { confirmDialog, toast } from '../store/ui';
import { Spinner } from './primitives';

const POLL_MS = 2000;

export function NextcloudSection() {
  const { t } = useTranslation();
  const { data: status, isLoading } = useNextcloud();
  if (isLoading || !status) return <Spinner />;
  return (
    <>
      <h3>{t('nextcloud.title')}</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        {t('nextcloud.intro')}
      </p>
      {status.connected ? (
        <ConnectedView
          key={JSON.stringify(status.settings)}
          serverUrl={status.serverUrl!}
          loginName={status.loginName!}
          settings={status.settings}
          policy={status.policy}
          maxUploadMb={status.maxUploadMb}
        />
      ) : (
        <ConnectForm />
      )}
    </>
  );
}

/* ------------------------------ Verbinden ------------------------------ */

function ConnectForm({ initialUrl = '', onDone }: { initialUrl?: string; onDone?: () => void }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const connect = useNextcloudConnect();
  const [serverUrl, setServerUrl] = useState(initialUrl);
  const [allowSelfSigned, setAllowSelfSigned] = useState(false);
  const [loginUrl, setLoginUrl] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const flow = useRef<{ id: string; win: Window | null; timer?: number } | null>(null);

  const stop = () => {
    if (flow.current?.timer) window.clearTimeout(flow.current.timer);
    flow.current = null;
    setLoginUrl(null);
    setBlocked(false);
  };
  useEffect(() => stop, []);

  const poll = async (id: string) => {
    if (flow.current?.id !== id) return;
    try {
      const { done } = await pollNextcloudLogin(id);
      if (flow.current?.id !== id) return;
      if (done) {
        flow.current.win?.close();
        stop();
        toast(t('nextcloud.connectedToast'));
        // Kalender & Kontakte der Nextcloud sind ab jetzt automatisch verbunden
        for (const key of [keys.nextcloud, keys.pim, keys.calendars, keys.addressbooks, ['contacts'], ['events']]) {
          void qc.invalidateQueries({ queryKey: key });
        }
        onDone?.();
        return;
      }
      flow.current.timer = window.setTimeout(() => void poll(id), POLL_MS);
    } catch (e) {
      stop();
      setError((e as Error).message);
    }
  };

  const start = async () => {
    setError(null);
    let url = serverUrl.trim();
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    // Fenster sofort im Klick öffnen – nach dem await würde der Pop-up-Blocker eingreifen
    const win = window.open('about:blank', '_blank');
    try {
      const res = await connect.mutateAsync({ serverUrl: url, allowSelfSigned });
      if (win) {
        win.opener = null;
        win.location.href = res.loginUrl;
      } else {
        setBlocked(true);
      }
      flow.current = { id: res.flowId, win };
      setLoginUrl(res.loginUrl);
      flow.current.timer = window.setTimeout(() => void poll(res.flowId), POLL_MS);
    } catch (e) {
      win?.close();
      setError((e as Error).message);
    }
  };

  if (loginUrl) {
    return (
      <div className="settings-section">
        <div className="alert info" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <Spinner /> {t('nextcloud.waiting')}
        </div>
        {blocked && <div className="alert warn">{t('nextcloud.popupBlocked')}</div>}
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <a className="btn" href={loginUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={16} /> {t('nextcloud.openLogin')}
          </a>
          <button className="btn" onClick={stop}>
            {t('nextcloud.cancel')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-section" style={{ maxWidth: 460 }}>
      <div className="field">
        <label htmlFor="nc-url">{t('nextcloud.serverUrl')}</label>
        <input
          id="nc-url"
          className="input"
          type="url"
          inputMode="url"
          placeholder="https://cloud.example.com"
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && serverUrl.trim() && void start()}
        />
        <span className="hint">{t('nextcloud.serverUrlHint')}</span>
      </div>
      <label className="settings-row switch">
        <div>{t('settings.allowSelfSigned')}</div>
        <input type="checkbox" checked={allowSelfSigned} onChange={(e) => setAllowSelfSigned(e.target.checked)} />
      </label>
      {error && <div className="alert">{error}</div>}
      <button className="btn primary" style={{ marginTop: 8 }} disabled={!serverUrl.trim() || connect.isPending} onClick={() => void start()}>
        {connect.isPending ? <Spinner /> : <Cloud size={16} />} {t('nextcloud.connect')}
      </button>
    </div>
  );
}

/* ------------------------------ Verbunden ------------------------------ */

function ConnectedView({
  serverUrl,
  loginName,
  settings,
  policy,
  maxUploadMb,
}: {
  serverUrl: string;
  loginName: string;
  settings: Settings;
  policy: NextcloudPolicyDTO | null;
  maxUploadMb: number;
}) {
  const { t } = useTranslation();
  const save = useNextcloudSettings();
  const disconnect = useNextcloudDisconnect();
  const [form, setForm] = useState<Settings>(settings);
  const [reconnect, setReconnect] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = JSON.stringify(form) !== JSON.stringify(settings);
  const setShare = (patch: Partial<CloudShareSettings>) => setForm((f) => ({ ...f, share: { ...f.share, ...patch } }));

  const submit = async () => {
    setError(null);
    try {
      await save.mutateAsync(form);
      toast(t('nextcloud.saved'));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const unlink = async () => {
    if (!(await confirmDialog({ title: t('nextcloud.disconnect'), message: t('nextcloud.disconnectConfirm'), danger: true, confirmLabel: t('nextcloud.disconnect') }))) return;
    await disconnect.mutateAsync();
    toast(t('nextcloud.disconnected'));
  };

  return (
    <>
      <div className="settings-section">
        <div className="alert info" style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Cloud size={16} />
          <span className="grow">{t('nextcloud.connected', { server: serverUrl.replace(/^https?:\/\//, ''), user: loginName })}</span>
          <button className="btn" onClick={() => setReconnect((r) => !r)}>
            {t('nextcloud.reconnect')}
          </button>
          <button className="btn danger" onClick={() => void unlink()} disabled={disconnect.isPending}>
            <Unlink size={16} /> {t('nextcloud.disconnect')}
          </button>
        </div>
        {reconnect && <ConnectForm initialUrl={serverUrl} onDone={() => setReconnect(false)} />}
      </div>

      <h4>{t('nextcloud.general')}</h4>
      <div className="settings-section" style={{ maxWidth: 520 }}>
        <div className="field">
          <label htmlFor="nc-threshold">{t('nextcloud.threshold')}</label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              id="nc-threshold"
              className="input"
              type="number"
              min={0.1}
              step={1}
              style={{ width: 110 }}
              value={form.thresholdMb}
              onChange={(e) => setForm((f) => ({ ...f, thresholdMb: Number(e.target.value) }))}
            />
            <span>MB</span>
          </div>
          <span className="hint">{t('nextcloud.thresholdHint', { max: maxUploadMb })}</span>
        </div>
        <div className="field">
          <label htmlFor="nc-folder">{t('nextcloud.folder')}</label>
          <input id="nc-folder" className="input" value={form.folder} onChange={(e) => setForm((f) => ({ ...f, folder: e.target.value }))} />
          <span className="hint">{t('nextcloud.folderHint')}</span>
        </div>
        <label className="settings-row switch">
          <div>{t('settings.allowSelfSigned')}</div>
          <input type="checkbox" checked={form.allowSelfSigned} onChange={(e) => setForm((f) => ({ ...f, allowSelfSigned: e.target.checked }))} />
        </label>
      </div>

      <h4>{t('nextcloud.shareDefaults')}</h4>
      <div className="settings-section" style={{ maxWidth: 520 }}>
        <ShareOptionsFields value={form.share} onChange={setShare} policy={policy} withNote />
      </div>

      {error && <div className="alert">{error}</div>}
      <button className="btn primary" disabled={!dirty || save.isPending} onClick={() => void submit()}>
        {save.isPending && <Spinner />} {t('common.save')}
      </button>
    </>
  );
}

/**
 * Felder für die Freigabe-Optionen – in den Einstellungen (Voreinstellungen) und im
 * Verfassen-Fenster (Abweichung für eine Nachricht). Vom Server erzwungene Optionen sind gesperrt.
 */
export function ShareOptionsFields({
  value,
  onChange,
  policy,
  withNote = false,
}: {
  value: CloudShareSettings;
  onChange: (patch: Partial<CloudShareSettings>) => void;
  policy: NextcloudPolicyDTO | null;
  withNote?: boolean;
}) {
  const { t } = useTranslation();
  const pwLocked = !!policy?.passwordEnforced;
  const expLocked = !!policy?.expireEnforced;
  const maxDays = expLocked ? (policy?.expireMaxDays ?? 7) : 365;
  const password = pwLocked ? 'generate' : value.password;
  const expireDays = expLocked && (value.expireDays === null || value.expireDays > maxDays) ? maxDays : value.expireDays;

  return (
    <>
      <div className="settings-row">
        <div>{t('nextcloud.permission')}</div>
        <div className="segmented">
          {(['read', 'edit'] as const).map((v) => (
            <button key={v} type="button" className={value.permission === v ? 'active' : ''} onClick={() => onChange({ permission: v })}>
              {t(v === 'read' ? 'nextcloud.permRead' : 'nextcloud.permEdit')}
            </button>
          ))}
        </div>
      </div>
      <label className="settings-row switch">
        <div>
          <div>{t('nextcloud.hideDownload')}</div>
          <div className="desc">{t('nextcloud.hideDownloadDesc')}</div>
        </div>
        <input type="checkbox" checked={value.hideDownload} onChange={(e) => onChange({ hideDownload: e.target.checked })} />
      </label>
      <div className="settings-row">
        <div>
          <div>{t('nextcloud.expire')}</div>
          {expLocked && <div className="desc">{t('nextcloud.enforced')}</div>}
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <div className="segmented">
            <button type="button" className={expireDays === null ? 'active' : ''} disabled={expLocked} onClick={() => onChange({ expireDays: null })}>
              {t('nextcloud.expireNever')}
            </button>
            <button type="button" className={expireDays !== null ? 'active' : ''} onClick={() => onChange({ expireDays: Math.min(14, maxDays) })}>
              {t('nextcloud.expireAfter')}
            </button>
          </div>
          {expireDays !== null && (
            <>
              <input
                className="input"
                type="number"
                min={1}
                max={maxDays}
                style={{ width: 80 }}
                value={expireDays}
                aria-label={t('nextcloud.days')}
                onChange={(e) => onChange({ expireDays: Math.max(1, Math.min(maxDays, Math.round(Number(e.target.value) || 1))) })}
              />
              <span>{t('nextcloud.days')}</span>
            </>
          )}
        </div>
      </div>
      <div className="settings-row">
        <div>
          <div>{t('nextcloud.password')}</div>
          <div className="desc">{pwLocked ? t('nextcloud.enforced') : t('nextcloud.passwordHint')}</div>
        </div>
        <div className="segmented">
          {(['none', 'generate'] as const).map((v) => (
            <button
              key={v}
              type="button"
              className={password === v ? 'active' : ''}
              disabled={pwLocked && v === 'none'}
              onClick={() => onChange({ password: v })}
            >
              {t(v === 'none' ? 'nextcloud.passwordNone' : 'nextcloud.passwordGenerate')}
            </button>
          ))}
        </div>
      </div>
      {withNote && (
        <div className="field" style={{ marginTop: 8 }}>
          <label htmlFor="nc-note">{t('nextcloud.note')}</label>
          <textarea id="nc-note" className="input" rows={2} maxLength={1000} value={value.note} onChange={(e) => onChange({ note: e.target.value })} />
          <span className="hint">{t('nextcloud.noteHint')}</span>
        </div>
      )}
    </>
  );
}
