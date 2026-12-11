import { useEffect, useRef, useState } from 'react';
import type { EventInstanceDTO } from '@postwerk/shared';
import { eventBounds } from '../../lib/date';

/** move = verschieben (Uhrzeit/Tag), resize-* = Beginn bzw. Ende ziehen, day = auf einen anderen Tag ziehen */
export type DragMode = 'move' | 'resize-start' | 'resize-end' | 'day';

export interface DragPreview {
  key: string;
  event: EventInstanceDTO;
  mode: DragMode;
  start: Date;
  end: Date;
  /** Ziel-Tag (YYYY-MM-DD) beim Ziehen auf Tageszellen */
  over?: string;
}

/** berechnet aus der Zeigerposition die neue Zeit (null = keine Änderung) */
export type DragCompute = (pe: PointerEvent) => { start: Date; end: Date; over?: string } | null;

export type EventChange = (e: EventInstanceDTO, start: Date, end: Date) => void;

export const eventKey = (e: EventInstanceDTO) => `${e.calendarId}|${e.id}|${e.recurrenceId ?? ''}`;

/** ab dieser Bewegung (px) wird aus einem Klick ein Ziehen */
const DRAG_THRESHOLD = 4;
/** Touch: Ziehen erst nach langem Druck, damit Scrollen weiter funktioniert */
const LONG_PRESS_MS = 400;
const TOUCH_SLOP = 8;

/**
 * Termine per Zeiger ziehen (Maus, Stift, Touch). Liefert die Vorschau während des Ziehens;
 * `suppressClick()` verhindert, dass nach dem Ziehen zusätzlich der Termin-Dialog aufgeht.
 */
export function useEventDrag(onChange?: EventChange) {
  const [preview, setPreview] = useState<DragPreview | null>(null);
  const suppress = useRef(false);
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRef.current?.(), []);

  const begin = (down: React.PointerEvent, event: EventInstanceDTO, mode: DragMode, compute: DragCompute) => {
    if (!onChange || event.readOnly || down.button !== 0) return;
    stopRef.current?.();
    down.stopPropagation();
    const x0 = down.clientX;
    const y0 = down.clientY;
    const touch = down.pointerType === 'touch';
    const orig = eventBounds(event);
    const key = eventKey(event);
    let armed = !touch;
    let active = false;
    let last: { start: Date; end: Date; over?: string } | null = null;
    const timer = touch
      ? window.setTimeout(() => {
          armed = true;
          navigator.vibrate?.(10);
        }, LONG_PRESS_MS)
      : 0;

    const move = (pe: PointerEvent) => {
      const dist = Math.hypot(pe.clientX - x0, pe.clientY - y0);
      if (!armed) {
        // vor Ablauf des langen Drucks bewegt: normales Scrollen
        if (dist > TOUCH_SLOP) stop();
        return;
      }
      if (!active) {
        if (dist < DRAG_THRESHOLD && !touch) return;
        active = true;
        document.body.classList.add('cal-dragging');
      }
      const r = compute(pe);
      if (!r) return;
      last = r;
      setPreview({ key, event, mode, start: r.start, end: r.end, over: r.over });
    };
    // Touch: Scrollen verhindern, sobald gezogen wird
    const touchMove = (te: TouchEvent) => {
      if (armed) te.preventDefault();
    };
    const up = () => {
      const result = last;
      const changed = active && !!result && (result.start.getTime() !== orig.start.getTime() || result.end.getTime() !== orig.end.getTime());
      // auch ein langer Druck ohne Bewegung öffnet den Dialog nicht
      if (active || (touch && armed)) blockClick();
      stop();
      if (changed && result) onChange(event, result.start, result.end);
    };
    const key_ = (k: KeyboardEvent) => {
      if (k.key !== 'Escape') return;
      if (active) blockClick();
      stop();
    };
    const blockClick = () => {
      suppress.current = true;
      window.setTimeout(() => (suppress.current = false), 0);
    };
    const stop = () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('keydown', key_);
      window.removeEventListener('touchmove', touchMove);
      document.body.classList.remove('cal-dragging');
      setPreview(null);
      stopRef.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('keydown', key_);
    if (touch) window.addEventListener('touchmove', touchMove, { passive: false });
    stopRef.current = stop;
  };

  return { preview, begin, suppressClick: () => suppress.current, enabled: !!onChange };
}
