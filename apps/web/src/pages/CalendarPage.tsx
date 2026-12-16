import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { CalendarDays, ChevronLeft, ChevronRight, List, Lock, Plus, Star } from 'lucide-react';
import type { CalendarDTO, EventInstanceDTO } from '@postwerk/shared';
import { useCalendars, useEvents, useMoveEvent, usePim, usePimSettings } from '../api/hooks';
import { choiceDialog, toast } from '../store/ui';
import { TitleBar } from '../components/TitleBar';
import { AppSwitcher } from '../components/AppSwitcher';
import { SettingsDialog } from '../components/SettingsDialog';
import { PimNotConnected } from '../components/PimNotConnected';
import { defaultCalendarOf, groupBySource } from '../lib/pim';
import { Spinner } from '../components/primitives';
import { AgendaView, MiniMonth, MonthView, TimeGrid } from '../components/calendar/views';
import { EventDialog, type EventTarget } from '../components/calendar/EventDialog';
import { useIsMobile } from '../lib/useIsMobile';
import { addDays, addMonths, browserTimezone, fmt, hm, isoWeek, parseYmd, startOfDay, startOfMonth, startOfWeek, ymd } from '../lib/date';

type View = 'month' | 'week' | 'day' | 'agenda';
const VIEWS: View[] = ['day', 'week', 'month', 'agenda'];
const AGENDA_DAYS = 30;

function rangeFor(view: View, date: Date): { from: Date; to: Date } {
  switch (view) {
    case 'month': {
      const from = startOfWeek(startOfMonth(date));
      return { from, to: addDays(from, 42) };
    }
    case 'week': {
      const from = startOfWeek(date);
      return { from, to: addDays(from, 7) };
    }
    case 'day':
      return { from: startOfDay(date), to: addDays(startOfDay(date), 1) };
    case 'agenda':
      return { from: startOfDay(date), to: addDays(startOfDay(date), AGENDA_DAYS) };
  }
}

export function CalendarPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const params = useParams();
  const isMobile = useIsMobile();
  const view: View = VIEWS.includes(params.view as View) ? (params.view as View) : isMobile ? 'agenda' : 'week';
  const date = params.date && /^\d{4}-\d{2}-\d{2}$/.test(params.date) ? parseYmd(params.date) : startOfDay(new Date());
  const pim = usePim();
  const connected = !!pim.data?.calendars;
  const calendars = useCalendars(connected);
  const pimSave = usePimSettings();
  const move = useMoveEvent();
  const hidden = useMemo(() => new Set(pim.data?.settings.hiddenCalendars ?? []), [pim.data]);
  const defaultCal = defaultCalendarOf(calendars.data, pim.data?.settings);
  /** Stern nur anbieten, wenn es etwas auszuwählen gibt */
  const canChooseDefault = (calendars.data?.filter((c) => !c.readOnly).length ?? 0) > 1;
  const { from, to } = rangeFor(view, date);
  const events = useEvents(from.toISOString(), to.toISOString(), connected);
  const [target, setTarget] = useState<EventTarget | null>(null);
  const [mobileView, setMobileView] = useState<'folders' | 'list'>('list');

  useEffect(() => {
    if (!isMobile) setMobileView('list');
  }, [isMobile]);

  const visible = useMemo(() => (events.data ?? []).filter((e) => !hidden.has(e.calendarId)), [events.data, hidden]);
  const go = (v: View, d: Date) => navigate(`/calendar/${v}/${ymd(d)}`);
  const step = (dir: 1 | -1) =>
    go(view, view === 'month' ? addMonths(date, dir) : view === 'week' ? addDays(date, 7 * dir) : view === 'agenda' ? addDays(date, AGENDA_DAYS * dir) : addDays(date, dir));

  const title =
    view === 'month'
      ? fmt(date, { month: 'long', year: 'numeric' })
      : view === 'week'
        ? `${fmt(from, { day: 'numeric', month: 'short' })} – ${fmt(addDays(to, -1), { day: 'numeric', month: 'short', year: 'numeric' })} · ${t('calendar.weekNo', { n: isoWeek(from) })}`
        : view === 'day'
          ? fmt(date, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
          : `${fmt(from, { day: 'numeric', month: 'short' })} – ${fmt(addDays(to, -1), { day: 'numeric', month: 'short', year: 'numeric' })}`;

  const openEvent = (e: EventInstanceDTO) => setTarget({ kind: 'existing', calendarId: e.calendarId, id: e.id, recurrenceId: e.recurrenceId });
  const create = (start: Date, end: Date, allDay: boolean) => setTarget({ kind: 'new', start, end, allDay });
  const newEvent = () => {
    const s = new Date(date);
    const now = new Date();
    s.setHours(now.getHours() + 1, 0, 0, 0);
    create(s, new Date(s.getTime() + 3_600_000), false);
  };
  const toggle = (id: string) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    pimSave.mutate({ hiddenCalendars: [...next] });
  };

  const makeDefault = (c: CalendarDTO) =>
    pimSave.mutate(
      { defaultCalendar: c.id },
      {
        onSuccess: () => toast(t('calendar.defaultSet', { name: c.name })),
        onError: (err) => toast((err as Error).message, { kind: 'error' }),
      },
    );

  /** Termin per Ziehen verschoben bzw. Länge geändert: bei Serien und Teilnehmern nachfragen, dann speichern */
  const changeEvent = async (e: EventInstanceDTO, start: Date, end: Date) => {
    let scope: 'this' | 'all' = 'all';
    if (e.recurring) {
      const choice = await choiceDialog({
        title: t('calendar.moveSeriesTitle'),
        message: t('calendar.moveSeriesMessage'),
        confirmLabel: t('calendar.moveThis'),
        altLabel: t('calendar.moveAll'),
      });
      if (!choice) return;
      scope = choice === 'confirm' ? 'this' : 'all';
    }
    let notify = false;
    if (e.hasAttendees) {
      const choice = await choiceDialog({
        title: t('calendar.notifyTitle'),
        message: t('calendar.notifyMessage'),
        confirmLabel: t('calendar.notifySend'),
        altLabel: t('calendar.notifySkip'),
      });
      if (!choice) return;
      notify = choice === 'confirm';
    }
    const local = (d: Date) => (e.allDay ? ymd(d) : `${ymd(d)}T${hm(d)}`);
    move.mutate(
      {
        calId: e.calendarId,
        id: e.id,
        recurrenceId: e.recurrenceId,
        body: { allDay: e.allDay, start: local(start), end: local(end), timezone: browserTimezone(), scope, recurrenceId: e.recurrenceId, notify },
      },
      {
        onSuccess: (res) =>
          res.inviteError ? toast(t('calendar.inviteFailed', { error: res.inviteError }), { kind: 'error' }) : toast(t('calendar.moved')),
        onError: (err) => toast((err as Error).message, { kind: 'error' }),
      },
    );
  };

  const viewProps = { events: visible, onEventClick: openEvent, onCreate: create, onEventChange: (e: EventInstanceDTO, s: Date, en: Date) => void changeEvent(e, s, en) };

  return (
    <div className="app">
      <TitleBar section="calendar" sideSwitch={connected} />
      {!pim.data ? (
        <div className="center-fill">
          <Spinner large />
        </div>
      ) : !connected ? (
        <div className="workspace">
          <section className="panel" style={{ flex: 1 }}>
            <PimNotConnected />
          </section>
        </div>
      ) : (
        <div className="workspace" data-view={isMobile ? mobileView : undefined}>
          <aside className="panel nav-panel" style={{ width: 250, flex: 'none' }}>
            <div className="nav cal-side">
              <div style={{ padding: '4px 4px 8px' }}>
                <button className="btn primary" style={{ width: '100%' }} onClick={newEvent} disabled={!calendars.data?.some((c) => !c.readOnly)}>
                  <Plus size={16} /> {t('calendar.newEvent')}
                </button>
              </div>
              <MiniMonth
                value={date}
                onChange={(d) => {
                  go(view, d);
                  setMobileView('list');
                }}
              />
              {calendars.isLoading && <Spinner />}
              {calendars.error && <div className="alert" style={{ margin: 8 }}>{(calendars.error as Error).message}</div>}
              {/* bei mehreren Quellen (Nextcloud, CalDAV-Konten) nach Quelle gruppiert */}
              {groupBySource(calendars.data ?? []).map(([source, list], _i, all) => (
                <div key={source}>
                  <div className="nav-section-title">{all.length > 1 ? source : t('calendar.calendars')}</div>
                  {list.map((c) => {
                    const isDefault = c.id === defaultCal?.id;
                    const starLabel = isDefault ? t('calendar.defaultCalendar') : t('calendar.makeDefault');
                    return (
                      <div key={c.id} className="cal-row">
                        <label className="cal-toggle">
                          <input type="checkbox" checked={!hidden.has(c.id)} onChange={() => toggle(c.id)} style={{ accentColor: c.color }} />
                          <span className="cal-swatch" style={{ background: c.color }} />
                          <span className="f-name">{c.name}</span>
                          {c.readOnly && (
                            <span className="f-lock" title={t('pim.readOnly')}>
                              <Lock size={12} />
                            </span>
                          )}
                        </label>
                        {canChooseDefault && !c.readOnly && (
                          <button
                            type="button"
                            className={`icon-btn cal-star${isDefault ? ' active' : ''}`}
                            aria-pressed={isDefault}
                            aria-label={`${c.name}: ${starLabel}`}
                            title={starLabel}
                            onClick={() => c.id !== pim.data?.settings.defaultCalendar && makeDefault(c)}
                          >
                            <Star size={14} fill={isDefault ? 'currentColor' : 'none'} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          <AppSwitcher section="calendar" variant="rail" />
          </aside>
          <div className="right-area">
            <section className="panel cal-main" style={{ flex: 1 }}>
              <div className="cal-toolbar">
                <button className="btn small" onClick={() => go(view, new Date())}>
                  {t('calendar.today')}
                </button>
                <button className="icon-btn" onClick={() => step(-1)} aria-label={t('calendar.prev')}>
                  <ChevronLeft size={18} />
                </button>
                <button className="icon-btn" onClick={() => step(1)} aria-label={t('calendar.next')}>
                  <ChevronRight size={18} />
                </button>
                <h2 className="cal-title">{title}</h2>
                {events.isFetching && <Spinner />}
                <div className="segmented cal-views">
                  {VIEWS.map((v) => (
                    <button key={v} className={view === v ? 'active' : ''} onClick={() => go(v, date)}>
                      {t(`calendar.${v}`)}
                    </button>
                  ))}
                </div>
              </div>
              {events.error && <div className="alert" style={{ margin: '0 12px 8px' }}>{(events.error as Error).message}</div>}
              <div className="cal-body">
                {view === 'month' && <MonthView anchor={date} {...viewProps} onDayClick={(d) => go('day', d)} />}
                {view === 'week' && <TimeGrid days={Array.from({ length: 7 }, (_, i) => addDays(from, i))} {...viewProps} onDayClick={(d) => go('day', d)} />}
                {view === 'day' && <TimeGrid days={[date]} {...viewProps} />}
                {view === 'agenda' && <AgendaView from={from} days={AGENDA_DAYS} events={visible} onEventClick={openEvent} />}
              </div>
            </section>
          </div>
        </div>
      )}
      {isMobile && connected && (
        <nav className="bottom-nav">
          <button className={mobileView === 'folders' ? 'active' : ''} onClick={() => setMobileView('folders')}>
            <CalendarDays size={20} /> {t('calendar.calendars')}
          </button>
          <button className="primary" onClick={newEvent}>
            <Plus size={20} /> {t('calendar.newEvent')}
          </button>
          <button className={mobileView === 'list' ? 'active' : ''} onClick={() => setMobileView('list')}>
            <List size={20} /> {t('calendar.agenda')}
          </button>
        </nav>
      )}
      {target && calendars.data && <EventDialog key={JSON.stringify(target)} target={target} calendars={calendars.data} onClose={() => setTarget(null)} />}
      <SettingsDialog />
    </div>
  );
}
