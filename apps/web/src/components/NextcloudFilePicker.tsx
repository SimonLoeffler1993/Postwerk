import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, File as FileIcon, Folder, Home } from 'lucide-react';
import type { NextcloudFileDTO } from '@postwerk/shared';
import { useNextcloudFiles } from '../api/hooks';
import { formatListDate, formatSize } from '../lib/format';
import { Dialog, Spinner } from './primitives';

/** Dateiauswahl aus der verbundenen Nextcloud (Mehrfachauswahl, auch über Ordner hinweg) */
export function NextcloudFilePicker({ onPick, onClose }: { onPick: (files: NextcloudFileDTO[]) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [dir, setDir] = useState('/');
  const [selected, setSelected] = useState<Map<string, NextcloudFileDTO>>(new Map());
  const { data, isLoading, error } = useNextcloudFiles(dir);

  const segments = dir.split('/').filter(Boolean);
  const toggle = (f: NextcloudFileDTO) =>
    setSelected((cur) => {
      const next = new Map(cur);
      if (next.has(f.path)) next.delete(f.path);
      else next.set(f.path, f);
      return next;
    });

  return (
    <Dialog
      wide
      title={t('ncPicker.title')}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={!selected.size} onClick={() => onPick([...selected.values()])}>
            {t('ncPicker.attach', { count: selected.size })}
          </button>
        </>
      }
    >
      <div className="nc-picker">
        <nav className="nc-crumbs" aria-label={t('ncPicker.title')}>
          <button className="btn ghost small" onClick={() => setDir('/')} title={t('ncPicker.root')}>
            <Home size={14} /> {t('ncPicker.root')}
          </button>
          {segments.map((seg, i) => (
            <span key={i} className="nc-crumb">
              <ChevronRight size={14} />
              <button className="btn ghost small" onClick={() => setDir(`/${segments.slice(0, i + 1).join('/')}`)}>
                {seg}
              </button>
            </span>
          ))}
        </nav>
        <div className="nc-list" role="listbox" aria-multiselectable="true">
          {isLoading && (
            <div className="nc-state">
              <Spinner />
            </div>
          )}
          {error && <div className="nc-state error">{t('ncPicker.error', { message: (error as Error).message })}</div>}
          {data && !data.length && <div className="nc-state">{t('ncPicker.empty')}</div>}
          {data?.map((f) =>
            f.isDir ? (
              <button key={f.path} className="nc-item" onClick={() => setDir(f.path)}>
                <span className="nc-check" />
                <Folder size={18} className="nc-icon dir" />
                <span className="nc-name">{f.name}</span>
                <span className="nc-meta" />
                <span className="nc-meta">{f.modified && formatListDate(f.modified)}</span>
              </button>
            ) : (
              <button key={f.path} className={`nc-item${selected.has(f.path) ? ' selected' : ''}`} role="option" aria-selected={selected.has(f.path)} onClick={() => toggle(f)}>
                <span className="nc-check">
                  <input type="checkbox" tabIndex={-1} readOnly checked={selected.has(f.path)} />
                </span>
                <FileIcon size={18} className="nc-icon" />
                <span className="nc-name">{f.name}</span>
                <span className="nc-meta">{formatSize(f.size)}</span>
                <span className="nc-meta">{f.modified && formatListDate(f.modified)}</span>
              </button>
            ),
          )}
        </div>
      </div>
    </Dialog>
  );
}
