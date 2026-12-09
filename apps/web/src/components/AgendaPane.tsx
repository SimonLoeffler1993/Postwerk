import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { CalendarDays, PanelRightClose, PanelRightOpen, Plus } from 'lucide-react';
import type { EventInstanceDTO } from '@postwerk/shared';
import { useCalendars, useEvents, useMe, useNextcloud, usePrefsMutation } from '../api/hooks';
import { addDays, eventBounds, onDay, startOfDay, ymd } from '../lib/date';
import { AgendaView, MiniMonth } from './calendar/views';
import { EventDialog, type EventTarget } from './calendar/EventDialog';
import { Spinner } from './primitives';

const DAYS = 7;

/** Terminübersicht rechts in der Mail-Ansicht (ein-/ausklappbar, Zustand in den Einstellungen) */
export function AgendaPane() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data: me } = useMe();
  const prefs = usePrefsMutation();
  const nc = useNextcloud();
  const collapsed = !!me?.prefs.agendaCollapsed;
  const [day, setDay] = useState(() => startOfDay(new Date()));

  const from = day.toISOString();
  const to = addDays(day, DAYS).toISOString();
  const connected = !!nc.data?.connected;
  const events = useEvents(from, to, connected);
  const calendars = useCalendars(connected);
  const canCreate = !!calendars.data?.some((c) => !c.readOnly);
  const [target, setTarget] = useState<EventTarget | null>(null);
  const hidden = useMemo(() => new Set(nc.data?.settings.pim.hiddenCalendars ?? []), [nc.data]);
  const visible = useMemo(
    () => (events.data ?? []).filter((e) => !hidden.has(e.calendarId)),
    [events.data, hidden],
  );

  const setCollapsed = (v: boolean) => prefs.mutate({ agendaCollapsed: v });
  const open = (e: EventInstanceDTO) => {
    // mehrtägige Termine, die vor dem gewählten Tag begonnen haben, am gewählten Tag zeigen
    const { start } = eventBounds(e);
    navigate(`/calendar/day/${ymd(start < day ? day : start)}`);
  };

  /** Neuer Termin am Tag d zur nächsten vollen Stunde, eine Stunde lang */
  const newEvent = (d: Date) => {
    const start = new Date(d);
    start.setHours(new Date().getHours() + 1, 0, 0, 0);
    setTarget({ kind: 'new', start, end: new Date(start.getTime() + 3_600_000), allDay: false });
  };
  const newButton = (d: Date, size: number) => (
    <button
      className="icon-btn"
      onClick={() => newEvent(d)}
      disabled={!canCreate}
      title={t('calendar.newEvent')}
      aria-label={t('calendar.newEvent')}
    >
      <Plus size={size} />
    </button>
  );
  const dialog = target && calendars.data && (
    <EventDialog
      key={JSON.stringify(target)}
      target={target}
      calendars={calendars.data}
      onClose={() => setTarget(null)}
    />
  );

  if (collapsed) {
    const today = new Date();
    const count = sameDayRange(day) ? visible.filter((e) => onDay(e, today)).length : 0;
    return (
      <>
        <aside className="panel agenda-panel collapsed">
          <button
            className="icon-btn"
            onClick={() => setCollapsed(false)}
            title={t('agenda.expand')}
            aria-label={t('agenda.expand')}
          >
            <PanelRightOpen size={18} />
          </button>
          <button
            className="icon-btn"
            onClick={() => setCollapsed(false)}
            title={t('agenda.title')}
            aria-label={t('agenda.title')}
          >
            <CalendarDays size={18} />
          </button>
          {count > 0 && <span className="badge">{count}</span>}
          {newButton(today, 18)}
        </aside>
        {dialog}
      </>
    );
  }

  return (
    <>
      <aside className="panel agenda-panel" aria-label={t('agenda.title')}>
        <div className="agenda-head">
          <span className="agenda-title">{t('agenda.title')}</span>
          {newButton(day, 16)}
          <button
            className="icon-btn"
            onClick={() => navigate(`/calendar/day/${ymd(day)}`)}
            title={t('agenda.openCalendar')}
            aria-label={t('agenda.openCalendar')}
          >
            <CalendarDays size={16} />
          </button>
          <button
            className="icon-btn"
            onClick={() => setCollapsed(true)}
            title={t('agenda.collapse')}
            aria-label={t('agenda.collapse')}
          >
            <PanelRightClose size={16} />
          </button>
        </div>
        <MiniMonth value={day} onChange={(d) => setDay(startOfDay(d))} />
        {events.isLoading ? (
          <Spinner />
        ) : events.error ? (
          <div className="alert" style={{ margin: 8 }}>
            {(events.error as Error).message}
          </div>
        ) : (
          <AgendaView from={day} days={DAYS} events={visible} onEventClick={open} />
        )}
      </aside>
      {dialog}
    </>
  );
}

/** Der geladene Zeitraum enthält heute (für das Badge im eingeklappten Zustand) */
function sameDayRange(from: Date): boolean {
  const now = new Date();
  return from <= now && now < addDays(from, DAYS);
}
