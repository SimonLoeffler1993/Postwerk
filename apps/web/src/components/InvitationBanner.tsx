import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, CalendarCheck, CalendarDays, CalendarX, Check, HelpCircle, MapPin, Repeat, X } from 'lucide-react';
import type { InvitationDTO, PartStat } from '@postwerk/shared';
import { useApplyInvitation, useCalendars, useInvitation, useNextcloud, useRespondInvitation } from '../api/hooks';
import { eventBounds, fmt, fmtTime, sameDay, ymd } from '../lib/date';
import { toast } from '../store/ui';
import { Spinner } from './primitives';

type Answer = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED';

/** Zeitspanne einer Einladung lesbar formatieren */
function when(inv: Pick<InvitationDTO, 'start' | 'end' | 'allDay'>): string {
  const { start, end } = eventBounds(inv);
  const day = (d: Date) => fmt(d, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
  if (inv.allDay) {
    const last = new Date(end.getTime() - 86_400_000);
    return sameDay(start, last) ? day(start) : `${day(start)} – ${day(last)}`;
  }
  return sameDay(start, end) ? `${day(start)}, ${fmtTime(start)} – ${fmtTime(end)}` : `${day(start)}, ${fmtTime(start)} – ${day(end)}, ${fmtTime(end)}`;
}

/** Banner für iCal-Einladungen (REQUEST), Absagen (CANCEL) und Antworten (REPLY) */
export function InvitationBanner({ accountId, messageId }: { accountId: string; messageId: string }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const q = useInvitation(accountId, messageId, true);
  const inv = q.data;
  const calendars = useCalendars(!!inv?.connected && inv.method === 'REQUEST');
  const defaultCal = useNextcloud().data?.settings.pim.defaultCalendar ?? null;
  const respond = useRespondInvitation(accountId, messageId);
  const apply = useApplyInvitation(accountId, messageId);
  const [calendarId, setCalendarId] = useState('');
  const [comment, setComment] = useState('');
  const [showComment, setShowComment] = useState(false);

  if (q.isLoading) {
    return (
      <div className="reader-banner invite">
        <Spinner /> <span className="muted">{t('invitation.request')} …</span>
      </div>
    );
  }
  // Nicht lesbare Einladungen bleiben einfach ein normaler Anhang
  if (!inv) return null;

  const writable = calendars.data?.filter((c) => !c.readOnly) ?? [];
  const selectedCal =
    calendarId ||
    inv.existing?.calendarId ||
    (defaultCal && writable.some((c) => c.id === defaultCal) ? defaultCal : '') ||
    writable[0]?.id ||
    '';
  const status = (p: PartStat) => t(`calendar.partstat.${p}`);
  const busy = respond.isPending || apply.isPending;
  const myStatus = inv.existing?.myPartstat ?? inv.myPartstat;

  const answer = (partstat: Answer) =>
    respond.mutate(
      { partstat, calendarId: selectedCal || undefined, comment: comment.trim() || undefined },
      {
        onSuccess: () => {
          toast(t('invitation.sent'));
          setShowComment(false);
          setComment('');
        },
        onError: (e) => toast((e as Error).message, { kind: 'error' }),
      },
    );

  const doApply = () =>
    apply.mutate(undefined, {
      onSuccess: (r) =>
        toast(r.changed ? t(inv.method === 'CANCEL' ? 'invitation.removed' : 'invitation.applied') : t('invitation.nothingToApply')),
      onError: (e) => toast((e as Error).message, { kind: 'error' }),
    });

  const showInCalendar = () => navigate(`/calendar/week/${ymd(eventBounds(inv).start)}`);

  const Icon = inv.method === 'CANCEL' ? CalendarX : inv.method === 'REPLY' ? CalendarCheck : CalendarDays;
  const heading =
    inv.method === 'CANCEL' ? t('invitation.cancelled') : inv.method === 'REPLY' ? t('invitation.reply') : t('invitation.request');

  return (
    <div className={`invite-card${inv.method === 'CANCEL' ? ' cancel' : ''}`}>
      <div className="invite-head">
        <Icon size={22} className="invite-icon" />
        <div className="invite-main">
          <div className="invite-kind">{heading}</div>
          <div className="invite-title">{inv.title || t('calendar.untitled')}</div>
          <div className="invite-meta">
            <span>{when(inv)}</span>
            {inv.recurring && (
              <span title={t('invitation.recurring')}>
                <Repeat size={13} /> {t('invitation.recurring')}
              </span>
            )}
            {inv.location && (
              <span>
                <MapPin size={13} /> {inv.location}
              </span>
            )}
          </div>
          {inv.organizer && inv.method !== 'REPLY' && (
            <div className="invite-meta">
              {t('calendar.organizer')}: {inv.organizer.name || inv.organizer.address}
            </div>
          )}
        </div>
        {inv.existing && (
          <button className="btn small ghost" onClick={showInCalendar}>
            <CalendarDays size={14} /> {t('invitation.showInCalendar')}
          </button>
        )}
      </div>

      {inv.method === 'REPLY' && inv.replyFrom && (
        <div className="invite-line">
          <span className={`partstat ps-${inv.replyFrom.partstat.toLowerCase()}`}>{status(inv.replyFrom.partstat)}</span>
          <span>{t('invitation.replyFrom', { name: inv.replyFrom.name || inv.replyFrom.address, status: status(inv.replyFrom.partstat) })}</span>
        </div>
      )}

      {inv.method === 'REQUEST' && inv.attendees.length > 0 && (
        <details className="invite-attendees">
          <summary>
            {t('calendar.attendees')} ({inv.attendees.length})
          </summary>
          <ul className="attendee-list">
            {inv.attendees.map((a) => (
              <li key={a.address}>
                <span>{a.name || a.address}</span>
                <span className={`partstat ps-${a.partstat.toLowerCase()}`}>{status(a.partstat)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {inv.outdated && (
        <div className="invite-line warn">
          <AlertTriangle size={14} /> {t('invitation.outdated')}
        </div>
      )}
      {inv.conflicts.length > 0 && inv.method === 'REQUEST' && (
        <div className="invite-line warn">
          <AlertTriangle size={14} />
          {t('invitation.conflicts', {
            list: inv.conflicts
              .slice(0, 3)
              .map((c) => (c.allDay ? c.title : `${c.title} (${fmtTime(new Date(c.start))})`))
              .join(', ') + (inv.conflicts.length > 3 ? ' …' : ''),
          })}
        </div>
      )}

      {!inv.connected ? (
        <div className="invite-line muted">{t('invitation.connectHint')}</div>
      ) : inv.method === 'REQUEST' ? (
        !inv.myAddress ? (
          <div className="invite-line muted">{t('invitation.notInvited')}</div>
        ) : (
          <>
            {myStatus && myStatus !== 'NEEDS-ACTION' && (
              <div className="invite-line">{t('invitation.yourAnswer', { status: status(myStatus) })}</div>
            )}
            <div className="invite-actions">
              <button className={`btn small${myStatus === 'ACCEPTED' ? ' primary' : ''}`} disabled={busy || inv.outdated} onClick={() => answer('ACCEPTED')}>
                <Check size={14} /> {t('invitation.accept')}
              </button>
              <button className={`btn small${myStatus === 'TENTATIVE' ? ' primary' : ''}`} disabled={busy || inv.outdated} onClick={() => answer('TENTATIVE')}>
                <HelpCircle size={14} /> {t('invitation.tentative')}
              </button>
              <button className={`btn small${myStatus === 'DECLINED' ? ' primary' : ''}`} disabled={busy || inv.outdated} onClick={() => answer('DECLINED')}>
                <X size={14} /> {t('invitation.decline')}
              </button>
              {!inv.existing && writable.length > 1 && (
                <select
                  className="select invite-cal"
                  value={selectedCal}
                  onChange={(e) => setCalendarId(e.target.value)}
                  aria-label={t('invitation.addTo')}
                  title={t('invitation.addTo')}
                >
                  {writable.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              )}
              {!showComment && (
                <button className="btn small ghost" onClick={() => setShowComment(true)} disabled={busy || inv.outdated}>
                  {t('invitation.comment')}
                </button>
              )}
              {busy && <Spinner />}
            </div>
            {showComment && (
              <input
                className="input invite-comment"
                placeholder={t('invitation.comment')}
                value={comment}
                maxLength={500}
                autoFocus
                onChange={(e) => setComment(e.target.value)}
              />
            )}
          </>
        )
      ) : inv.method === 'CANCEL' ? (
        inv.existing && (
          <div className="invite-actions">
            <button className="btn small danger" onClick={doApply} disabled={busy}>
              <CalendarX size={14} /> {t('invitation.removeFromCalendar')}
            </button>
            {busy && <Spinner />}
          </div>
        )
      ) : inv.method === 'REPLY' ? (
        inv.existing ? (
          <div className="invite-actions">
            <button className="btn small" onClick={doApply} disabled={busy || inv.outdated}>
              <CalendarCheck size={14} /> {t('invitation.applyReply')}
            </button>
            {busy && <Spinner />}
          </div>
        ) : (
          <div className="invite-line muted">{t('invitation.nothingToApply')}</div>
        )
      ) : null}
    </div>
  );
}
