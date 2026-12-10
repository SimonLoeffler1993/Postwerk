import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Copy, Download, Info, ShieldAlert, ShieldCheck, ShieldX, XCircle } from 'lucide-react';
import type { AuthCheckDTO, FindingLevel, HeaderAnalysisDTO, HeaderCategory, HeaderVerdict } from '@postwerk/shared';
import { useMessageHeaders } from '../api/hooks';
import { formatFullDate } from '../lib/format';
import { toast } from '../store/ui';
import { Dialog, Spinner } from './primitives';

type Tab = 'analysis' | 'grouped' | 'raw';
const TABS: Tab[] = ['analysis', 'grouped', 'raw'];
const TAB_KEY = 'pw.headerTab';

const initialTab = (): Tab => {
  const v = localStorage.getItem(TAB_KEY);
  return TABS.includes(v as Tab) ? (v as Tab) : 'analysis';
};

const LEVEL_ICON: Record<FindingLevel, typeof Info> = { ok: CheckCircle2, info: Info, warn: AlertTriangle, bad: XCircle };
const VERDICT_ICON: Record<HeaderVerdict, typeof Info> = { ok: ShieldCheck, suspicious: ShieldAlert, spam: ShieldX };

function authLevel(c: AuthCheckDTO): FindingLevel {
  switch (c.result) {
    case 'pass':
      return 'ok';
    case 'fail':
      return 'bad';
    case null:
      return 'info';
    default:
      return 'warn';
  }
}

function useDuration() {
  const { t } = useTranslation();
  return (sec: number) => {
    if (sec < 60) return t('headers.durSec', { n: sec });
    if (sec < 3600) return t('headers.durMin', { n: Math.round(sec / 60) });
    return t('headers.durHour', { n: Math.floor(sec / 3600), m: Math.round((sec % 3600) / 60) });
  };
}

function Analysis({ data }: { data: HeaderAnalysisDTO }) {
  const { t } = useTranslation();
  const duration = useDuration();
  const VerdictIcon = VERDICT_ICON[data.verdict];
  const { spam } = data;
  return (
    <div className="hdr-analysis">
      <div className={`hdr-verdict lvl-${data.verdict === 'ok' ? 'ok' : data.verdict === 'spam' ? 'bad' : 'warn'}`}>
        <VerdictIcon size={28} />
        <div>
          <div className="hdr-verdict-title">{t(`headers.verdict.${data.verdict}`)}</div>
          <div className="muted">{t(`headers.verdictDesc.${data.verdict}`)}</div>
        </div>
      </div>

      <div className="hdr-chips">
        {(['spf', 'dkim', 'dmarc'] as const).map((m) => {
          const c = data.auth[m];
          return (
            <span key={m} className={`hdr-chip lvl-${authLevel(c)}`} title={c.domain}>
              <b>{m.toUpperCase()}</b> {c.result ?? t('headers.notChecked')}
              {c.domain && <span className="hdr-chip-domain">{c.domain}</span>}
            </span>
          );
        })}
        {(spam.score !== null || spam.flagged !== null) && (
          <span
            className={`hdr-chip lvl-${spam.flagged || (spam.score !== null && spam.threshold !== null && spam.score >= spam.threshold) ? 'bad' : 'ok'}`}
            title={spam.source ?? undefined}
          >
            <b>{t('headers.spamScore')}</b>{' '}
            {spam.score !== null ? `${spam.score}${spam.threshold !== null ? ` / ${spam.threshold}` : ''}` : spam.flagged ? t('headers.flagged') : t('headers.notFlagged')}
          </span>
        )}
      </div>

      <h3 className="hdr-h">{t('headers.findings')}</h3>
      {data.findings.length === 0 ? (
        <div className="muted">{t('headers.noFindings')}</div>
      ) : (
        <ul className="hdr-findings">
          {data.findings.map((f, i) => {
            const Icon = LEVEL_ICON[f.level];
            return (
              <li key={i} className={`lvl-${f.level}`}>
                <Icon size={16} />
                <span>{t(`headers.finding.${f.code}`, { ...f.params, defaultValue: f.code })}</span>
              </li>
            );
          })}
        </ul>
      )}

      {data.hops.length > 0 && (
        <>
          <h3 className="hdr-h">{t('headers.route', { count: data.hops.length })}</h3>
          <ol className="hdr-hops">
            {data.hops.map((h, i) => (
              <li key={i}>
                <div className="hdr-hop-main">
                  <span className="hdr-mono">{h.from ?? '?'}</span>
                  <span className="muted"> → </span>
                  <span className="hdr-mono">{h.by ?? '?'}</span>
                  {h.with && <span className="muted"> ({h.with})</span>}
                </div>
                <div className="muted hdr-hop-meta">
                  {h.date ? formatFullDate(h.date) : t('headers.noDate')}
                  {h.delaySec !== undefined && ` · +${duration(h.delaySec)}`}
                </div>
              </li>
            ))}
          </ol>
        </>
      )}

      <p className="muted hdr-disclaimer">{t('headers.disclaimer')}</p>
    </div>
  );
}

function Grouped({ data }: { data: HeaderAnalysisDTO }) {
  const { t } = useTranslation();
  const [closed, setClosed] = useState<Partial<Record<HeaderCategory, boolean>>>({ other: true, technical: true });
  return (
    <div className="hdr-groups">
      {data.groups.map((g) => {
        const open = !closed[g.category];
        return (
          <section key={g.category}>
            <button type="button" className="hdr-group-head" onClick={() => setClosed((c) => ({ ...c, [g.category]: open }))}>
              {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <span>{t(`headers.category.${g.category}`)}</span>
              <span className="badge">{g.headers.length}</span>
            </button>
            {open && (
              <dl className="hdr-list">
                {g.headers.map((h, i) => (
                  <div key={i}>
                    <dt>{h.name}</dt>
                    <dd>{h.value}</dd>
                  </div>
                ))}
              </dl>
            )}
          </section>
        );
      })}
    </div>
  );
}

function Raw({ raw, subject }: { raw: string; subject: string }) {
  const { t } = useTranslation();
  const copy = () => void navigator.clipboard?.writeText(raw).then(() => toast(t('headers.copied')));
  const download = () => {
    const url = URL.createObjectURL(new Blob([raw], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(subject || 'header').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80)}-header.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="hdr-raw">
      <div className="hdr-raw-actions">
        <button type="button" className="btn small" onClick={copy}>
          <Copy size={14} /> {t('headers.copy')}
        </button>
        <button type="button" className="btn small" onClick={download}>
          <Download size={14} /> {t('headers.download')}
        </button>
      </div>
      <pre className="hdr-mono">{raw}</pre>
    </div>
  );
}

export function HeaderDialog({ accountId, messageId, subject, onClose }: { accountId: string; messageId: string; subject: string; onClose: () => void }) {
  const { t } = useTranslation();
  const q = useMessageHeaders(accountId, messageId, true);
  const [tab, setTabState] = useState<Tab>(initialTab);
  const setTab = (v: Tab) => {
    setTabState(v);
    localStorage.setItem(TAB_KEY, v);
  };
  return (
    <Dialog title={t('headers.title')} onClose={onClose} wide>
      <div className="segmented hdr-tabs" role="tablist">
        {TABS.map((v) => (
          <button key={v} type="button" role="tab" aria-selected={tab === v} className={tab === v ? 'active' : ''} onClick={() => setTab(v)}>
            {t(`headers.tab.${v}`)}
          </button>
        ))}
      </div>
      {q.isPending ? (
        <div className="hdr-center">
          <Spinner />
        </div>
      ) : q.isError ? (
        <div className="hdr-center">
          <span>{(q.error as Error).message}</span>
          <button className="btn small" onClick={() => void q.refetch()}>
            {t('common.retry')}
          </button>
        </div>
      ) : tab === 'analysis' ? (
        <Analysis data={q.data} />
      ) : tab === 'grouped' ? (
        <Grouped data={q.data} />
      ) : (
        <Raw raw={q.data.raw} subject={subject} />
      )}
    </Dialog>
  );
}
