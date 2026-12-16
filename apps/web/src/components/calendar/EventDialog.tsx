import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarDays, Clock, Lock, MapPin, Repeat, Trash2, Users } from 'lucide-react';
import type { AddressDTO, AttendeeDTO, CalendarDTO, EventDTO, RecurrenceDTO } from '@postwerk/shared';
import { useAccounts, useDeleteEvent, useEvent, usePim, useSaveEvent } from '../../api/hooks';
import { defaultCalendarOf, sourceLabel } from '../../lib/pim';
import { addDays, browserTimezone, hm, parseYmd, ymd } from '../../lib/date';
import { toast } from '../../store/ui';
import { Dialog, Spinner } from '../primitives';
import { LocationInput, rememberLocation } from '../LocationInput';
import { RecipientInput } from '../RecipientInput';

export type EventTarget =
  | { kind: 'new'; start: Date; end: Date; allDay: boolean }
  | { kind: 'existing'; calendarId: string; id: string; recurrenceId: string | null };

const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
/**
 * Uhrzeit in 5-Minuten-Schritten (Auswahl, Pfeiltasten); genaue Zeiten lassen sich weiter eintippen.
 * Ohne `min` zählt der Browser die Schritte ab der aktuellen Uhrzeit statt ab der vollen Stunde.
 */
const TIME_STEP = { step: 300, min: '00:00' };
const REMINDERS = [0, 5, 10, 15, 30, 60, 120, 1440, 2880, 10080];

interface Form {
  title: string;
  allDay: boolean;
  startDate: string;
  startTime: string;
  endDate: string;
  endTime: string;
  calendarId: string;
  location: string;
  description: string;
  /** '' = keine, 'custom' = unveränderte komplexe Regel */
  freq: '' | RecurrenceDTO['freq'] | 'custom';
  interval: number;
  byDay: string[];
  ends: 'never' | 'on' | 'after';
  until: string;
  count: number;
  reminder: number | null;
  attendees: AddressDTO[];
  /** "accountId|identityId" oder '' = keine Einladungen */
  sender: string;
}

const weekdayOf = (d: Date) => WEEKDAYS[(d.getDay() + 6) % 7];

function formFromNew(t: Extract<EventTarget, { kind: 'new' }>, calendarId: string, reminder: number | null): Form {
  const end = t.allDay ? addDays(t.end, -1) : t.end;
  return {
    title: '',
    allDay: t.allDay,
    startDate: ymd(t.start),
    startTime: hm(t.start),
    endDate: ymd(end),
    endTime: hm(t.end),
    calendarId,
    location: '',
    description: '',
    freq: '',
    interval: 1,
    byDay: [weekdayOf(t.start)],
    ends: 'never',
    until: ymd(addDays(t.start, 30)),
    count: 10,
    reminder: t.allDay ? null : reminder,
    attendees: [],
    sender: '',
  };
}

function formFromEvent(e: EventDTO): Form {
  const start = e.allDay ? parseYmd(e.start) : new Date(e.start);
  const endRaw = e.allDay ? addDays(parseYmd(e.end), -1) : new Date(e.end);
  const end = endRaw < start ? start : endRaw;
  const r = e.recurrence;
  return {
    title: e.title,
    allDay: e.allDay,
    startDate: ymd(start),
    startTime: hm(start),
    endDate: ymd(end),
    endTime: hm(end),
    calendarId: e.calendarId,
    location: e.location,
    description: e.description,
    freq: e.recurrenceCustom ? 'custom' : (r?.freq ?? ''),
    interval: r?.interval ?? 1,
    byDay: r?.byDay?.length ? r.byDay : [weekdayOf(start)],
    ends: r?.count ? 'after' : r?.until ? 'on' : 'never',
    until: r?.until ?? ymd(addDays(start, 30)),
    count: r?.count ?? 10,
    reminder: e.reminderMinutes,
    attendees: e.attendees.map((a) => ({ name: a.name, address: a.address })),
    sender: '',
  };
}

function reminderLabel(n: number, t: (k: string, o?: Record<string, unknown>) => string) {
  if (n === 0) return t('calendar.reminderAtStart');
  if (n % 1440 === 0) return t('calendar.reminderDays', { n: n / 1440 });
  if (n % 60 === 0) return t('calendar.reminderHours', { n: n / 60 });
  return t('calendar.reminderMinutes', { n });
}

export function EventDialog({ target, calendars, onClose }: { target: EventTarget; calendars: CalendarDTO[]; onClose: () => void }) {
  const { t } = useTranslation();
  const pimStatus = usePim();
  const { data: accounts } = useAccounts();
  const existing = useEvent(
    target.kind === 'existing' ? target.calendarId : undefined,
    target.kind === 'existing' ? target.id : undefined,
    target.kind === 'existing' ? target.recurrenceId : null,
  );
  const save = useSaveEvent();
  const del = useDeleteEvent();
  const writable = calendars.filter((c) => !c.readOnly);
  const pim = pimStatus.data?.settings;
  const defaultCal = defaultCalendarOf(calendars, pim);

  const [form, setForm] = useState<Form | null>(() =>
    target.kind === 'new' && defaultCal ? formFromNew(target, defaultCal.id, pim?.defaultReminder ?? null) : null,
  );
  const [ask, setAsk] = useState<'save' | 'delete' | null>(null);
  const [notify, setNotify] = useState(true);

  /** Absender für Einladungen: alle Identitäten mit Schreibrecht */
  const senders = useMemo(
    () =>
      (accounts ?? [])
        .filter((a) => a.access !== 'read')
        .flatMap((a) => (a.identities.length ? a.identities : [{ id: '', email: a.email, name: a.name }]).map((i) => ({ value: `${a.id}|${i.id}`, label: `${i.name ? `${i.name} ` : ''}<${i.email}> · ${a.name}`, email: i.email.toLowerCase(), accountId: a.id }))),
    [accounts],
  );
  const myAddresses = useMemo(() => new Set(senders.map((s) => s.email)), [senders]);

  const ev = existing.data;
  useEffect(() => {
    if (ev && !form) {
      const f = formFromEvent(ev);
      const org = ev.organizer?.address.toLowerCase();
      f.sender = senders.find((s) => s.email === org)?.value ?? senders[0]?.value ?? '';
      setForm(f);
    }
  }, [ev, form, senders]);
  useEffect(() => {
    if (form && !form.sender && senders.length && target.kind === 'new') setForm((f) => (f ? { ...f, sender: senders[0].value } : f));
  }, [senders, form, target.kind]);

  const cal = calendars.find((c) => c.id === (ev?.calendarId ?? form?.calendarId));
  const readOnly = !!ev?.readOnly || (!!cal && cal.readOnly);
  const foreign = !!ev?.organizer && !myAddresses.has(ev.organizer.address.toLowerCase());
  const isSeries = !!ev && (!!ev.recurrence || !!ev.recurrenceCustom);
  const occurrence = target.kind === 'existing' ? target.recurrenceId : null;
  const partstat = new Map<string, AttendeeDTO>((ev?.attendees ?? []).map((a) => [a.address.toLowerCase(), a]));

  if (!form) {
    return (
      <Dialog title={t('calendar.title')} onClose={onClose}>
        {existing.error ? (
          <div className="alert">{(existing.error as Error).message}</div>
        ) : !defaultCal && target.kind === 'new' ? (
          <div className="alert">{t('calendar.readOnly')}</div>
        ) : (
          <div className="center-fill" style={{ padding: 24 }}>
            <Spinner />
          </div>
        )}
      </Dialog>
    );
  }

  const set = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const setStartDate = (v: string) =>
    setForm((f) => {
      if (!f || !v) return f;
      // Dauer beibehalten
      const shift = parseYmd(v).getTime() - parseYmd(f.startDate).getTime();
      return { ...f, startDate: v, endDate: ymd(new Date(parseYmd(f.endDate).getTime() + shift)) };
    });
  const setStartTime = (v: string) =>
    setForm((f) => {
      if (!f || !v) return f;
      const s0 = new Date(`${f.startDate}T${f.startTime}`);
      const e0 = new Date(`${f.endDate}T${f.endTime}`);
      const s1 = new Date(`${f.startDate}T${v}`);
      const e1 = new Date(s1.getTime() + Math.max(0, e0.getTime() - s0.getTime()));
      return { ...f, startTime: v, endDate: ymd(e1), endTime: hm(e1) };
    });

  const sender = senders.find((s) => s.value === form.sender);
  const sendsInvites = !foreign && !!sender && form.attendees.length > 0;

  const buildEvent = () => {
    const recurrence: RecurrenceDTO | null | undefined =
      form.freq === 'custom'
        ? undefined
        : form.freq === ''
          ? null
          : {
              freq: form.freq,
              interval: Math.max(1, form.interval || 1),
              ...(form.freq === 'WEEKLY' ? { byDay: form.byDay.length ? form.byDay : [weekdayOf(parseYmd(form.startDate))] } : {}),
              until: form.ends === 'on' ? form.until : null,
              count: form.ends === 'after' ? Math.max(1, form.count || 1) : null,
            };
    return {
      title: form.title.trim(),
      allDay: form.allDay,
      start: form.allDay ? form.startDate : `${form.startDate}T${form.startTime}`,
      end: form.allDay ? ymd(addDays(parseYmd(form.endDate), 1)) : `${form.endDate}T${form.endTime}`,
      timezone: browserTimezone(),
      location: form.location,
      description: form.description,
      ...(recurrence !== undefined ? { recurrence } : {}),
      reminderMinutes: form.reminder,
      attendees: foreign ? (ev?.attendees ?? []).map((a) => ({ address: a.address, name: a.name, role: a.role })) : form.attendees,
    };
  };

  const doSave = async (scope: 'all' | 'this') => {
    setAsk(null);
    const event = buildEvent();
    if (event.end < event.start) return toast(t('calendar.endBeforeStart'), { kind: 'error' });
    const [accountId, identityId] = (form.sender || '|').split('|');
    try {
      const res = await save.mutateAsync({
        calId: ev ? ev.calendarId : form.calendarId,
        id: ev?.id,
        body: {
          event,
          ...(ev && form.calendarId !== ev.calendarId ? { calendarId: form.calendarId } : {}),
          scope,
          recurrenceId: scope === 'this' ? occurrence : null,
          invite: sendsInvites ? { accountId, ...(identityId ? { identityId } : {}) } : null,
          ...(ev ? { etag: ev.etag } : {}),
        },
      });
      if (res.inviteError) toast(t('calendar.inviteFailed', { error: res.inviteError }), { kind: 'error' });
      else toast(t('calendar.saved'));
      rememberLocation(form.location);
      onClose();
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  const doDelete = async (scope: 'all' | 'this') => {
    if (!ev) return;
    setAsk(null);
    try {
      const res = await del.mutateAsync({
        calId: ev.calendarId,
        id: ev.id,
        scope,
        recurrenceId: scope === 'this' ? occurrence : null,
        notify: notify && !foreign && ev.attendees.length && sender ? sender.accountId : undefined,
      });
      if (res.inviteError) toast(t('calendar.inviteFailed', { error: res.inviteError }), { kind: 'error' });
      else toast(t('calendar.deleted'));
      onClose();
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  const onSave = () => (isSeries && occurrence ? setAsk('save') : void doSave('all'));
  const onDelete = () => setAsk('delete');

  const busy = save.isPending || del.isPending;
  const footer = readOnly ? (
    <button className="btn" onClick={onClose}>
      {t('common.close')}
    </button>
  ) : ask ? (
    <div className="ev-ask">
      <span>
        {ask === 'delete'
          ? isSeries && occurrence
            ? t('calendar.seriesDelete')
            : t('calendar.deleteConfirm', { title: form.title || t('calendar.untitled') })
          : t('calendar.seriesEdit')}
      </span>
      {ask === 'delete' && !foreign && (ev?.attendees.length ?? 0) > 0 && sender && (
        <label className="checkbox">
          <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> {t('calendar.notifyAttendees')}
        </label>
      )}
      <button className="btn ghost" onClick={() => setAsk(null)}>
        {t('common.cancel')}
      </button>
      {isSeries && occurrence ? (
        <>
          <button className={`btn${ask === 'delete' ? ' danger' : ''}`} onClick={() => void (ask === 'delete' ? doDelete('this') : doSave('this'))} disabled={busy}>
            {t('calendar.thisOnly')}
          </button>
          <button className={`btn primary${ask === 'delete' ? ' danger solid' : ''}`} onClick={() => void (ask === 'delete' ? doDelete('all') : doSave('all'))} disabled={busy}>
            {t('calendar.allEvents')}
          </button>
        </>
      ) : (
        <button className="btn danger solid" onClick={() => void doDelete('all')} disabled={busy}>
          {t('common.delete')}
        </button>
      )}
    </div>
  ) : (
    <>
      {ev && (
        <button className="btn ghost danger" onClick={onDelete} disabled={busy} style={{ marginRight: 'auto' }}>
          <Trash2 size={15} /> {t('common.delete')}
        </button>
      )}
      <button className="btn ghost" onClick={onClose}>
        {t('common.cancel')}
      </button>
      <button className="btn primary" onClick={onSave} disabled={busy}>
        {busy ? <Spinner /> : null} {t('common.save')}
      </button>
    </>
  );

  return (
    <Dialog title={ev ? form.title || t('calendar.untitled') : t('calendar.newEvent')} onClose={onClose} footer={footer} wide>
      <div className="event-form">
        {readOnly && (
          <div className="alert info">
            <Lock size={15} /> <span>{t('calendar.readOnly')}</span>
          </div>
        )}
        {foreign && ev?.organizer && (
          <div className="alert info">
            <Users size={15} /> <span>{t('calendar.foreignEvent', { name: ev.organizer.name || ev.organizer.address })}</span>
          </div>
        )}
        <fieldset disabled={readOnly} className="plain-fieldset">
          <div className="field">
            <input
              className="input ev-title-input"
              placeholder={t('calendar.eventTitle')}
              value={form.title}
              onChange={(e) => set('title', e.target.value)}
              autoFocus={!ev}
              aria-label={t('calendar.eventTitle')}
            />
          </div>

          <div className="ev-row">
            <Clock size={16} className="ev-icon" />
            <div className="ev-times">
              <label className="checkbox">
                <input type="checkbox" checked={form.allDay} onChange={(e) => set('allDay', e.target.checked)} /> {t('calendar.allDay')}
              </label>
              <div className="ev-time-row">
                <span className="ev-lbl">{t('calendar.start')}</span>
                <input className="input" type="date" value={form.startDate} onChange={(e) => setStartDate(e.target.value)} />
                {!form.allDay && <input className="input" type="time" {...TIME_STEP} value={form.startTime} onChange={(e) => setStartTime(e.target.value)} />}
              </div>
              <div className="ev-time-row">
                <span className="ev-lbl">{t('calendar.end')}</span>
                <input className="input" type="date" value={form.endDate} min={form.startDate} onChange={(e) => e.target.value && set('endDate', e.target.value)} />
                {!form.allDay && <input className="input" type="time" {...TIME_STEP} value={form.endTime} onChange={(e) => e.target.value && set('endTime', e.target.value)} />}
              </div>
            </div>
          </div>

          <div className="ev-row">
            <Repeat size={16} className="ev-icon" />
            <div className="ev-repeat">
              <select
                className="select"
                value={form.freq}
                onChange={(e) => set('freq', e.target.value as Form['freq'])}
                disabled={!!occurrence}
                aria-label={t('calendar.repeat')}
              >
                <option value="">{t('calendar.repeatNone')}</option>
                <option value="DAILY">{t('calendar.repeatDaily')}</option>
                <option value="WEEKLY">{t('calendar.repeatWeekly')}</option>
                <option value="MONTHLY">{t('calendar.repeatMonthly')}</option>
                <option value="YEARLY">{t('calendar.repeatYearly')}</option>
                {form.freq === 'custom' && <option value="custom">{t('calendar.repeatCustom')}</option>}
              </select>
              {form.freq && form.freq !== 'custom' && !occurrence && (
                <>
                  <div className="ev-inline">
                    <span>{t('calendar.every')}</span>
                    <input className="input" type="number" min={1} max={999} style={{ width: 70 }} value={form.interval} onChange={(e) => set('interval', Number(e.target.value))} />
                    <span>{t(`calendar.intervalUnit.${form.freq}`)}</span>
                  </div>
                  {form.freq === 'WEEKLY' && (
                    <div className="ev-inline">
                      <span>{t('calendar.onDays')}</span>
                      <div className="segmented weekdays">
                        {WEEKDAYS.map((d, i) => (
                          <button
                            key={d}
                            type="button"
                            className={form.byDay.includes(d) ? 'active' : ''}
                            onClick={() => set('byDay', form.byDay.includes(d) ? form.byDay.filter((x) => x !== d) : [...form.byDay, d])}
                          >
                            {addDays(new Date(2024, 0, 1), i).toLocaleDateString(undefined, { weekday: 'narrow' })}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div className="ev-inline">
                    <span>{t('calendar.ends')}</span>
                    <select className="select" style={{ width: 'auto' }} value={form.ends} onChange={(e) => set('ends', e.target.value as Form['ends'])}>
                      <option value="never">{t('calendar.endsNever')}</option>
                      <option value="on">{t('calendar.endsOn')}</option>
                      <option value="after">{t('calendar.endsAfter')}</option>
                    </select>
                    {form.ends === 'on' && <input className="input" type="date" style={{ width: 'auto' }} value={form.until} min={form.startDate} onChange={(e) => set('until', e.target.value)} />}
                    {form.ends === 'after' && (
                      <>
                        <input className="input" type="number" min={1} max={5000} style={{ width: 80 }} value={form.count} onChange={(e) => set('count', Number(e.target.value))} />
                        <span>{t('calendar.occurrences')}</span>
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>

          <div className="ev-row">
            <CalendarDays size={16} className="ev-icon" />
            <div className="ev-two">
              <select className="select" value={form.calendarId} onChange={(e) => set('calendarId', e.target.value)} aria-label={t('calendar.calendar')} disabled={!!occurrence}>
                {(readOnly ? calendars : writable).map((c) => (
                  <option key={c.id} value={c.id}>
                    {sourceLabel(c, calendars)}
                  </option>
                ))}
              </select>
              <select
                className="select"
                value={form.reminder ?? ''}
                onChange={(e) => set('reminder', e.target.value === '' ? null : Number(e.target.value))}
                aria-label={t('calendar.reminder')}
              >
                <option value="">
                  {t('calendar.reminder')}: {t('calendar.reminderNone')}
                </option>
                {[...new Set([...REMINDERS, ...(form.reminder !== null ? [form.reminder] : [])])]
                  .sort((a, b) => a - b)
                  .map((n) => (
                    <option key={n} value={n}>
                      {reminderLabel(n, t)}
                    </option>
                  ))}
              </select>
            </div>
          </div>

          <div className="ev-row">
            <MapPin size={16} className="ev-icon" />
            <LocationInput value={form.location} onChange={(v) => set('location', v)} />
          </div>

          <div className="ev-row">
            <Users size={16} className="ev-icon" />
            <div className="ev-attendees">
              {foreign || readOnly ? (
                <ul className="attendee-list">
                  {(ev?.attendees ?? []).map((a) => (
                    <li key={a.address}>
                      <span>{a.name || a.address}</span>
                      <span className={`partstat ps-${a.partstat.toLowerCase()}`}>{t(`calendar.partstat.${a.partstat}`)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <>
                  <div className="input-like">
                    <RecipientInput label={t('calendar.attendees')} value={form.attendees} onChange={(v) => set('attendees', v)} />
                  </div>
                  {form.attendees.some((a) => partstat.has(a.address.toLowerCase())) && (
                    <ul className="attendee-list">
                      {form.attendees
                        .map((a) => partstat.get(a.address.toLowerCase()))
                        .filter((a): a is AttendeeDTO => !!a)
                        .map((a) => (
                          <li key={a.address}>
                            <span>{a.name || a.address}</span>
                            <span className={`partstat ps-${a.partstat.toLowerCase()}`}>{t(`calendar.partstat.${a.partstat}`)}</span>
                          </li>
                        ))}
                    </ul>
                  )}
                  {form.attendees.length > 0 && (
                    <div className="ev-inline">
                      <span>{t('calendar.sendFrom')}</span>
                      <select className="select" value={form.sender} onChange={(e) => set('sender', e.target.value)}>
                        <option value="">{t('calendar.noInvite')}</option>
                        {senders.map((s) => (
                          <option key={s.value} value={s.value}>
                            {s.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          <div className="field" style={{ marginTop: 8 }}>
            <textarea
              className="textarea"
              rows={4}
              placeholder={t('calendar.description')}
              value={form.description}
              onChange={(e) => set('description', e.target.value)}
              aria-label={t('calendar.description')}
            />
          </div>
        </fieldset>
      </div>
    </Dialog>
  );
}
