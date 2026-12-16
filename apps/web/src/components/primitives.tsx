import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useUi } from '../store/ui';
import { colorFor, initials } from '../lib/format';

/* -------------------------------- Menü -------------------------------- */

export type MenuEntry =
  | 'sep'
  | { header: string }
  | {
      label: string;
      icon?: ReactNode;
      onClick: () => void;
      disabled?: boolean;
      danger?: boolean;
      hint?: string;
      checked?: boolean;
      indent?: number;
    };

export type MenuAnchor = { x: number; y: number } | DOMRect;

export function Menu({ anchor, items, onClose }: { anchor: MenuAnchor; items: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: -9999, top: -9999 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    let left: number;
    let top: number;
    if ('width' in anchor) {
      left = anchor.left;
      top = anchor.bottom + 4;
      if (top + h > window.innerHeight - 8) top = Math.max(8, anchor.top - h - 4);
    } else {
      left = anchor.x;
      top = anchor.y;
      if (top + h > window.innerHeight - 8) top = Math.max(8, window.innerHeight - h - 8);
    }
    if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
    setPos({ left, top });
  }, [anchor]);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onClose();
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      // Pfeiltasten wandern durch die Einträge, ohne Kürzel der Seite auszulösen
      e.preventDefault();
      e.stopPropagation();
      const entries = [...(ref.current?.querySelectorAll<HTMLElement>('.menu-item:not(:disabled)') ?? [])];
      if (!entries.length) return;
      const i = entries.indexOf(document.activeElement as HTMLElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % entries.length : i <= 0 ? entries.length - 1 : i - 1;
      entries[next].focus();
    };
    const t = setTimeout(() => {
      document.addEventListener('mousedown', onDown);
      document.addEventListener('contextmenu', onDown);
    });
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onClose);
    window.addEventListener('resize', onClose);
    return () => {
      clearTimeout(t);
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('contextmenu', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onClose);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);

  return createPortal(
    <div ref={ref} className="menu" role="menu" style={pos} onContextMenu={(e) => e.preventDefault()}>
      {items.map((it, i) => {
        if (it === 'sep') return <div key={i} className="menu-sep" />;
        if ('header' in it)
          return (
            <div key={i} className="menu-header">
              {it.header}
            </div>
          );
        return (
          <button
            key={i}
            role="menuitem"
            className={`menu-item${it.danger ? ' danger' : ''}`}
            disabled={it.disabled}
            style={it.indent ? { paddingLeft: 10 + it.indent * 14 } : undefined}
            onClick={() => {
              onClose();
              it.onClick();
            }}
          >
            {it.checked !== undefined ? (
              <Check size={16} style={{ visibility: it.checked ? 'visible' : 'hidden' }} />
            ) : (
              it.icon
            )}
            <span className="mi-label">{it.label}</span>
            {it.hint && <span className="mi-hint">{it.hint}</span>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

/** Hook für Menüs: open(anchor, items) */
export function useMenu() {
  const [state, setState] = useState<{ anchor: MenuAnchor; items: MenuEntry[] } | null>(null);
  const open = (anchor: MenuAnchor | HTMLElement | React.MouseEvent, items: MenuEntry[]) => {
    let a: MenuAnchor;
    if (anchor instanceof HTMLElement) a = anchor.getBoundingClientRect();
    else if ('clientX' in anchor) a = { x: anchor.clientX, y: anchor.clientY };
    else a = anchor;
    setState({ anchor: a, items });
  };
  const element = state ? <Menu anchor={state.anchor} items={state.items} onClose={() => setState(null)} /> : null;
  return { open, element };
}

/* -------------------------------- Dialog -------------------------------- */

export function Dialog({
  title,
  children,
  footer,
  onClose,
  wide,
}: {
  title: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  wide?: boolean;
}) {
  const { t } = useTranslation();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return createPortal(
    <div className="dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} title={t('common.close')} aria-label={t('common.close')}>
            <X size={18} />
          </button>
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** Globaler Host für confirmDialog()/promptDialog() */
export function DialogHost() {
  const { t } = useTranslation();
  const dialog = useUi((s) => s.dialog);
  const setDialog = useUi((s) => s.setDialog);
  const [value, setValue] = useState('');
  useEffect(() => setValue(dialog?.input?.value ?? ''), [dialog]);
  if (!dialog) return null;
  const close = (v: string | boolean | null) => {
    setDialog(null);
    dialog.resolve(v);
  };
  const confirm = () => close(dialog.input ? value.trim() || null : true);
  return (
    <Dialog
      title={dialog.title}
      onClose={() => close(null)}
      footer={
        <>
          <button className="btn" onClick={() => close(null)}>
            {t('common.cancel')}
          </button>
          {dialog.altLabel && !dialog.input && (
            <button className="btn" onClick={() => close('alt')}>
              {dialog.altLabel}
            </button>
          )}
          <button className={`btn ${dialog.danger ? 'danger solid' : 'primary'}`} onClick={confirm} autoFocus={!dialog.input}>
            {dialog.confirmLabel ?? t('common.ok')}
          </button>
        </>
      }
    >
      {dialog.message && <p style={{ marginTop: 0 }}>{dialog.message}</p>}
      {dialog.input && (
        <div className="field">
          <label>{dialog.input.label}</label>
          <input
            className="input"
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && confirm()}
          />
        </div>
      )}
    </Dialog>
  );
}

/* -------------------------------- Toasts -------------------------------- */

export function Toasts() {
  const toasts = useUi((s) => s.toasts);
  const dismiss = useUi((s) => s.dismissToast);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`toast${t.kind === 'error' ? ' error' : ''}`}>
          <span style={{ flex: 1 }}>{t.text}</span>
          {t.action && (
            <button
              onClick={() => {
                t.action!.run();
                dismiss(t.id);
              }}
            >
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

/* -------------------------------- Avatar -------------------------------- */

export function Avatar({ name, email, size = 32 }: { name?: string; email?: string; size?: number }) {
  const label = name || email || '?';
  return (
    <span
      className="avatar"
      style={{ width: size, height: size, fontSize: Math.round(size * 0.38), background: colorFor(email || label) }}
      aria-hidden
    >
      {initials(label)}
    </span>
  );
}

/* -------------------------------- Splitter -------------------------------- */

export function Splitter({
  onResize,
  horizontal,
}: {
  /** liefert die Verschiebung in px seit Beginn */
  onResize: (delta: number, done: boolean) => void;
  horizontal?: boolean;
}) {
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (e: React.PointerEvent) => {
    e.preventDefault();
    const start = horizontal ? e.clientY : e.clientX;
    setDragging(true);
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onResize((horizontal ? ev.clientY : ev.clientX) - start, false);
    const up = (ev: PointerEvent) => {
      setDragging(false);
      onResize((horizontal ? ev.clientY : ev.clientX) - start, true);
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };
  return (
    <div
      className={`splitter${horizontal ? ' horizontal' : ''}${dragging ? ' dragging' : ''}`}
      onPointerDown={onPointerDown}
      role="separator"
      aria-orientation={horizontal ? 'horizontal' : 'vertical'}
    />
  );
}

export function Spinner({ large }: { large?: boolean }) {
  return <span className={`spinner${large ? ' large' : ''}`} role="progressbar" />;
}
