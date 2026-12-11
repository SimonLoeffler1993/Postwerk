import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronLeft, ChevronRight, MapPin, Repeat, Users } from 'lucide-react';
import type { EventInstanceDTO } from '@postwerk/shared';
import {
  addDays,
  addMonths,
  DAY_MS,
  eventBounds,
  fmt,
  fmtTime,
  isoWeek,
  onDay,
  sameDay,
  startOfDay,
  startOfMonth,
  startOfWeek,
  weekdayNames,
  parseYmd,
  ymd,
} from '../../lib/date';
import { eventKey, useEventDrag, type DragCompute, type DragPreview, type EventChange } from './useEventDrag';

const HOUR_PX = 48;

export interface ViewProps {
  events: EventInstanceDTO[];
  onEventClick: (e: EventInstanceDTO) => void;
  onCreate: (start: Date, end: Date, allDay: boolean) => void;
  /** Termin per Ziehen verschoben bzw. in der Länge geändert */
  onEventChange?: EventChange;
}

/** Raster beim Ziehen (Minuten) */
const SNAP_MIN = 15;
const MIN_PX = 60_000;

/** Ziehen auf eine andere Tageszelle (Monat, Ganztagsleiste): Datum ändern, Uhrzeit und Dauer bleiben */
function dayCompute(e: EventInstanceDTO, cell: Date): DragCompute {
  const b = eventBounds(e);
  const utc = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return (pe) => {
    const el = document.elementFromPoint(pe.clientX, pe.clientY)?.closest<HTMLElement>('[data-date]');
    if (!el?.dataset.date) return null;
    const delta = Math.round((utc(parseYmd(el.dataset.date)) - utc(cell)) / DAY_MS);
    return { start: addDays(b.start, delta), end: addDays(b.end, delta), over: el.dataset.date };
  };
}

/** CSS-Klassen eines ziehbaren Termins */
function dragClass(e: EventInstanceDTO, preview: DragPreview | null, enabled: boolean) {
  return `${enabled && !e.readOnly ? ' draggable' : ''}${preview?.key === eventKey(e) ? ' drag-source' : ''}`;
}

const sortEvents = (a: EventInstanceDTO, b: EventInstanceDTO) =>
  Number(b.allDay) - Number(a.allDay) || a.start.localeCompare(b.start) || a.title.localeCompare(b.title);

function eventClass(e: EventInstanceDTO) {
  return `cal-event${e.myPartstat === 'DECLINED' ? ' declined' : ''}${e.myPartstat === 'NEEDS-ACTION' || e.myPartstat === 'TENTATIVE' ? ' tentative' : ''}`;
}

function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const h = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(h);
  }, [intervalMs]);
  return now;
}

function EventTitle({ e }: { e: EventInstanceDTO }) {
  const { t } = useTranslation();
  return <>{e.title || t('calendar.untitled')}</>;
}

/* --------------------------------- Monat --------------------------------- */

export function MonthView({ anchor, events, onEventClick, onCreate, onEventChange, onDayClick }: ViewProps & { anchor: Date; onDayClick: (d: Date) => void }) {
  const { t } = useTranslation();
  const drag = useEventDrag(onEventChange);
  const today = new Date();
  const start = startOfWeek(startOfMonth(anchor));
  const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
  const names = weekdayNames('short');
  const MAX = 3;

  return (
    <div className="cal-month">
      <div className="cal-month-head">
        <span className="cal-wk" />
        {names.map((n) => (
          <span key={n}>{n}</span>
        ))}
      </div>
      <div className="cal-month-grid">
        {Array.from({ length: 6 }, (_, row) => (
          <div className="cal-month-row" key={row}>
            <span className="cal-wk">{isoWeek(days[row * 7])}</span>
            {days.slice(row * 7, row * 7 + 7).map((d) => {
              const list = events.filter((e) => onDay(e, d)).sort(sortEvents);
              const out = d.getMonth() !== anchor.getMonth();
              return (
                <div
                  key={d.toISOString()}
                  data-date={ymd(d)}
                  className={`cal-cell${out ? ' out' : ''}${sameDay(d, today) ? ' today' : ''}${drag.preview?.over === ymd(d) ? ' drop-target' : ''}`}
                  onDoubleClick={(ev) => {
                    if (ev.target !== ev.currentTarget) return;
                    const s = new Date(d);
                    s.setHours(9);
                    onCreate(s, new Date(s.getTime() + 3_600_000), false);
                  }}
                >
                  <button className="cal-daynum" onClick={() => onDayClick(d)}>
                    {d.getDate()}
                  </button>
                  {list.slice(0, MAX).map((e) => (
                    <button
                      key={`${e.id}-${e.recurrenceId ?? ''}`}
                      className={`${eventClass(e)} chip-${e.allDay ? 'allday' : 'timed'}${dragClass(e, drag.preview, drag.enabled)}`}
                      style={{ '--ev-color': e.color } as React.CSSProperties}
                      onPointerDown={(pe) => drag.begin(pe, e, 'day', dayCompute(e, d))}
                      onClick={() => !drag.suppressClick() && onEventClick(e)}
                      title={e.title}
                    >
                      {!e.allDay && <span className="ev-time">{fmtTime(eventBounds(e).start)}</span>}
                      <span className="ev-title">
                        <EventTitle e={e} />
                      </span>
                    </button>
                  ))}
                  {list.length > MAX && (
                    <button className="cal-more" onClick={() => onDayClick(d)}>
                      {t('calendar.more', { n: list.length - MAX })}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/* ------------------------------ Woche / Tag ------------------------------ */

interface Placed {
  e: EventInstanceDTO;
  top: number;
  height: number;
  col: number;
  cols: number;
  start: Date;
  end: Date;
}

/** Überlappende Termine nebeneinander anordnen */
function layoutDay(events: EventInstanceDTO[], day: Date): Placed[] {
  const s0 = startOfDay(day).getTime();
  const items = events
    .map((e) => {
      const b = eventBounds(e);
      const from = Math.max(b.start.getTime(), s0);
      const to = Math.min(Math.max(b.end.getTime(), b.start.getTime() + 15 * 60_000), s0 + DAY_MS);
      return { e, start: b.start, end: b.end, s: (from - s0) / 60_000, en: (to - s0) / 60_000 };
    })
    .sort((a, b) => a.s - b.s || b.en - a.en);
  const out: Placed[] = [];
  let cluster: (Placed & { en: number })[] = [];
  let colsEnd: number[] = [];
  let clusterEnd = -1;
  const flush = () => {
    for (const c of cluster) out.push({ ...c, cols: colsEnd.length });
    cluster = [];
    colsEnd = [];
  };
  for (const it of items) {
    if (it.s >= clusterEnd) flush();
    let col = colsEnd.findIndex((end) => end <= it.s);
    if (col === -1) {
      col = colsEnd.length;
      colsEnd.push(it.en);
    } else colsEnd[col] = it.en;
    clusterEnd = Math.max(clusterEnd, it.en);
    const height = Math.max(((it.en - it.s) * HOUR_PX) / 60, 20);
    cluster.push({ e: it.e, top: (it.s * HOUR_PX) / 60, height, col, cols: 0, start: it.start, end: it.end, en: it.en });
  }
  flush();
  return out;
}

/** Termine, die in der Ganztagsleiste erscheinen (ganztägig oder ≥ 24 h) */
const inAllDayRow = (e: EventInstanceDTO) => {
  if (e.allDay) return true;
  const b = eventBounds(e);
  return b.end.getTime() - b.start.getTime() >= DAY_MS;
};

export function TimeGrid({ days, events, onEventClick, onCreate, onEventChange, onDayClick }: ViewProps & { days: Date[]; onDayClick?: (d: Date) => void }) {
  const { t } = useTranslation();
  const now = useNow();
  const scroller = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const drag = useEventDrag(onEventChange);
  const preview = drag.preview && drag.preview.mode !== 'day' ? drag.preview : null;

  /** Ziehen im Zeitraster: verschieben (auch auf andere Tage) oder Beginn/Ende ändern, Raster 15 min */
  const timeCompute = (e: EventInstanceDTO, col: number, mode: 'move' | 'resize-start' | 'resize-end', down: React.PointerEvent): DragCompute => {
    const b = eventBounds(e);
    const duration = b.end.getTime() - b.start.getTime();
    const y0 = down.clientY - (body.current?.getBoundingClientRect().top ?? 0);
    let target = col;
    return (pe) => {
      const sc = scroller.current;
      const el = body.current;
      if (!sc || !el) return null;
      // am Rand automatisch scrollen
      const sr = sc.getBoundingClientRect();
      if (pe.clientY < sr.top + 32) sc.scrollTop -= 16;
      else if (pe.clientY > sr.bottom - 32) sc.scrollTop += 16;
      const dy = pe.clientY - el.getBoundingClientRect().top - y0;
      const dm = Math.round(((dy / HOUR_PX) * 60) / SNAP_MIN) * SNAP_MIN;
      if (mode === 'resize-start') {
        const start = Math.min(b.start.getTime() + dm * MIN_PX, b.end.getTime() - SNAP_MIN * MIN_PX);
        return { start: new Date(start), end: b.end };
      }
      if (mode === 'resize-end') {
        const end = Math.max(b.end.getTime() + dm * MIN_PX, b.start.getTime() + SNAP_MIN * MIN_PX);
        return { start: b.start, end: new Date(end) };
      }
      const over = document.elementFromPoint(pe.clientX, pe.clientY)?.closest<HTMLElement>('[data-col]');
      if (over?.dataset.col) target = Number(over.dataset.col);
      const start = new Date(addDays(b.start, target - col).getTime() + dm * MIN_PX);
      return { start, end: new Date(start.getTime() + duration) };
    };
  };
  const hours = Array.from({ length: 24 }, (_, h) => h);

  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 7 * HOUR_PX;
  }, []);

  const allDay = useMemo(() => days.map((d) => events.filter((e) => inAllDayRow(e) && onDay(e, d)).sort(sortEvents)), [days, events]);
  const timed = useMemo(() => days.map((d) => layoutDay(events.filter((e) => !inAllDayRow(e) && onDay(e, d)), d)), [days, events]);
  const cols = { gridTemplateColumns: `56px repeat(${days.length}, minmax(0, 1fr))` };

  return (
    <div className="cal-grid">
      <div className="cal-grid-head" style={cols}>
        <span className="cal-wk">{t('calendar.weekNo', { n: isoWeek(days[0]) })}</span>
        {days.map((d) => (
          <button key={d.toISOString()} className={`cal-grid-day${sameDay(d, now) ? ' today' : ''}`} onClick={() => onDayClick?.(d)}>
            <span>{fmt(d, { weekday: 'short' })}</span>
            <strong>{d.getDate()}</strong>
          </button>
        ))}
      </div>
      <div className="cal-allday" style={cols}>
        <span className="cal-allday-label">{t('calendar.allDay')}</span>
        {allDay.map((list, i) => (
          <div
            key={i}
            data-date={ymd(days[i])}
            className={`cal-allday-cell${drag.preview?.over === ymd(days[i]) ? ' drop-target' : ''}`}
            onDoubleClick={(ev) => ev.target === ev.currentTarget && onCreate(days[i], addDays(days[i], 1), true)}
          >
            {list.map((e) => (
              <button
                key={`${e.id}-${e.recurrenceId ?? ''}`}
                className={`${eventClass(e)} chip-allday${dragClass(e, drag.preview, drag.enabled)}`}
                style={{ '--ev-color': e.color } as React.CSSProperties}
                onPointerDown={(pe) => drag.begin(pe, e, 'day', dayCompute(e, days[i]))}
                onClick={() => !drag.suppressClick() && onEventClick(e)}
                title={e.title}
              >
                <span className="ev-title">
                  <EventTitle e={e} />
                </span>
              </button>
            ))}
          </div>
        ))}
      </div>
      <div className="cal-grid-scroll" ref={scroller}>
        <div className="cal-grid-body" ref={body} style={{ ...cols, height: 24 * HOUR_PX }}>
          <div className="cal-hours">
            {hours.map((h) => (
              <span key={h} style={{ top: h * HOUR_PX }}>
                {h > 0 ? `${String(h).padStart(2, '0')}:00` : ''}
              </span>
            ))}
          </div>
          {days.map((d, i) => (
            <div
              key={d.toISOString()}
              data-col={i}
              className="cal-col"
              onClick={(ev) => {
                if (ev.target !== ev.currentTarget || drag.suppressClick()) return;
                const rect = ev.currentTarget.getBoundingClientRect();
                const minutes = Math.floor(((ev.clientY - rect.top) / HOUR_PX) * 2) * 30;
                const s = new Date(startOfDay(d).getTime() + minutes * 60_000);
                onCreate(s, new Date(s.getTime() + 3_600_000), false);
              }}
            >
              {timed[i].map((p) => (
                <button
                  key={`${p.e.id}-${p.e.recurrenceId ?? ''}`}
                  className={`${eventClass(p.e)} cal-block${dragClass(p.e, drag.preview, drag.enabled)}`}
                  style={
                    {
                      '--ev-color': p.e.color,
                      top: p.top,
                      height: p.height - 2,
                      left: `calc(${(p.col / p.cols) * 100}% + 2px)`,
                      width: `calc(${100 / p.cols}% - 4px)`,
                    } as React.CSSProperties
                  }
                  onPointerDown={(pe) => drag.begin(pe, p.e, 'move', timeCompute(p.e, i, 'move', pe))}
                  onClick={() => !drag.suppressClick() && onEventClick(p.e)}
                  title={`${fmtTime(p.start)} – ${fmtTime(p.end)} ${p.e.title}`}
                >
                  {drag.enabled && !p.e.readOnly && (
                    <>
                      {/* Griffe zum Ändern von Beginn bzw. Ende (nur dort, wo der Termin auch beginnt/endet) */}
                      {sameDay(p.start, d) && (
                        <span className="ev-resize top" aria-hidden onPointerDown={(pe) => drag.begin(pe, p.e, 'resize-start', timeCompute(p.e, i, 'resize-start', pe))} />
                      )}
                      {p.end.getTime() <= addDays(startOfDay(d), 1).getTime() && (
                        <span className="ev-resize bottom" aria-hidden onPointerDown={(pe) => drag.begin(pe, p.e, 'resize-end', timeCompute(p.e, i, 'resize-end', pe))} />
                      )}
                    </>
                  )}
                  <span className="ev-title">
                    <EventTitle e={p.e} />
                  </span>
                  {p.height > 34 && (
                    <span className="ev-time">
                      {fmtTime(p.start)} – {fmtTime(p.end)}
                    </span>
                  )}
                  {p.height > 54 && p.e.location && <span className="ev-loc">{p.e.location}</span>}
                </button>
              ))}
              {preview && <DragGhost preview={preview} day={d} />}
              {sameDay(d, now) && <span className="cal-now" style={{ top: ((now.getHours() * 60 + now.getMinutes()) * HOUR_PX) / 60 }} />}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Vorschau eines gezogenen Termins im Zeitraster (Abschnitt dieses Tages) */
function DragGhost({ preview, day }: { preview: DragPreview; day: Date }) {
  const s0 = startOfDay(day).getTime();
  const from = Math.max(preview.start.getTime(), s0);
  const to = Math.min(preview.end.getTime(), s0 + DAY_MS);
  if (to <= from && !(preview.start.getTime() === preview.end.getTime() && sameDay(preview.start, day))) return null;
  const top = ((from - s0) / MIN_PX) * (HOUR_PX / 60);
  const height = Math.max(((to - from) / MIN_PX) * (HOUR_PX / 60), 20);
  return (
    <div className="cal-event cal-block drag-preview" style={{ '--ev-color': preview.event.color, top, height: height - 2, left: 2, width: 'calc(100% - 4px)' } as React.CSSProperties}>
      <span className="ev-time">
        {fmtTime(preview.start)} – {fmtTime(preview.end)}
      </span>
      <span className="ev-title">
        <EventTitle e={preview.event} />
      </span>
    </div>
  );
}

/* --------------------------------- Liste --------------------------------- */

export function AgendaView({ from, days, events, onEventClick }: Omit<ViewProps, 'onCreate'> & { from: Date; days: number }) {
  const { t } = useTranslation();
  const today = new Date();
  const groups = Array.from({ length: days }, (_, i) => addDays(from, i))
    .map((d) => ({ d, list: events.filter((e) => onDay(e, d)).sort(sortEvents) }))
    .filter((g) => g.list.length);
  if (!groups.length) return <p className="muted" style={{ padding: 20 }}>{t('calendar.noEvents')}</p>;
  return (
    <div className="cal-agenda">
      {groups.map(({ d, list }) => (
        <section key={d.toISOString()}>
          <h3 className={sameDay(d, today) ? 'today' : ''}>{fmt(d, { weekday: 'long', day: 'numeric', month: 'long' })}</h3>
          {list.map((e) => {
            const b = eventBounds(e);
            return (
              <button
                key={`${e.id}-${e.recurrenceId ?? ''}`}
                className={`cal-agenda-item${e.myPartstat === 'DECLINED' ? ' declined' : ''}`}
                style={{ '--ev-color': e.color } as React.CSSProperties}
                onClick={() => onEventClick(e)}
              >
                <span className="ag-time">{e.allDay ? t('calendar.allDay') : `${fmtTime(b.start)} – ${fmtTime(b.end)}`}</span>
                <span className="ag-bar" />
                <span className="ag-main">
                  <span className="ag-title">
                    <EventTitle e={e} />
                  </span>
                  {e.location && (
                    <span className="ag-sub">
                      <MapPin size={12} /> {e.location}
                    </span>
                  )}
                </span>
                {e.recurring && <Repeat size={14} className="muted" />}
                {e.hasAttendees && <Users size={14} className="muted" />}
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}

/* ------------------------------- Mini-Monat ------------------------------- */

export function MiniMonth({ value, onChange }: { value: Date; onChange: (d: Date) => void }) {
  const { t } = useTranslation();
  const [month, setMonth] = useState(() => startOfMonth(value));
  useEffect(() => setMonth(startOfMonth(value)), [value]);
  const start = startOfWeek(month);
  const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
  const today = new Date();
  return (
    <div className="mini-month">
      <div className="mini-head">
        <button className="icon-btn" onClick={() => setMonth(addMonths(month, -1))} aria-label={t('calendar.prev')}>
          <ChevronLeft size={16} />
        </button>
        <span>{fmt(month, { month: 'long', year: 'numeric' })}</span>
        <button className="icon-btn" onClick={() => setMonth(addMonths(month, 1))} aria-label={t('calendar.next')}>
          <ChevronRight size={16} />
        </button>
      </div>
      <div className="mini-grid">
        {weekdayNames('narrow').map((n, i) => (
          <span key={i} className="mini-wd">
            {n}
          </span>
        ))}
        {days.map((d) => (
          <button
            key={d.toISOString()}
            className={`mini-day${d.getMonth() !== month.getMonth() ? ' out' : ''}${sameDay(d, today) ? ' today' : ''}${sameDay(d, value) ? ' sel' : ''}`}
            onClick={() => onChange(d)}
          >
            {d.getDate()}
          </button>
        ))}
      </div>
    </div>
  );
}
