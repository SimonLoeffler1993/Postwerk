import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, File as FileIcon, Folder, Home } from 'lucide-react';
import type { NextcloudFileDTO } from '@postwerk/shared';
import { useNextcloudFiles } from '../api/hooks';
import { formatListDate, formatSize } from '../lib/format';
import { Dialog, Spinner } from './primitives';

/** Ordnerinhalt mit Pfadleiste. Ohne `onToggle` sind nur Ordner wählbar, Dateien dienen der Orientierung. */
function NextcloudBrowser({
  dir,
  setDir,
  title,
  selected,
  onToggle,
}: {
  dir: string;
  setDir: (dir: string) => void;
  title: string;
  selected?: Map<string, NextcloudFileDTO>;
  onToggle?: (f: NextcloudFileDTO) => void;
}) {
  const { t } = useTranslation();
  const { data, isLoading, error } = useNextcloudFiles(dir);
  const segments = dir.split('/').filter(Boolean);

  return (
    <div className="nc-picker">
      <nav className="nc-crumbs" aria-label={title}>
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
      <div className="nc-list" {...(onToggle ? { role: 'listbox', 'aria-multiselectable': true } : {})}>
        {isLoading && (
          <div className="nc-state">
            <Spinner />
          </div>
        )}
        {error && <div className="nc-state error">{t('ncPicker.error', { message: (error as Error).message })}</div>}
        {data && !data.length && <div className="nc-state">{t('ncPicker.empty')}</div>}
        {data?.map((f) => {
          if (f.isDir)
            return (
              <button key={f.path} className="nc-item" onClick={() => setDir(f.path)}>
                <span className="nc-check" />
                <Folder size={18} className="nc-icon dir" />
                <span className="nc-name">{f.name}</span>
                <span className="nc-meta" />
                <span className="nc-meta">{f.modified && formatListDate(f.modified)}</span>
              </button>
            );
          const checked = !!selected?.has(f.path);
          const cells = (
            <>
              <span className="nc-check">{onToggle && <input type="checkbox" tabIndex={-1} readOnly checked={checked} />}</span>
              <FileIcon size={18} className="nc-icon" />
              <span className="nc-name">{f.name}</span>
              <span className="nc-meta">{formatSize(f.size)}</span>
              <span className="nc-meta">{f.modified && formatListDate(f.modified)}</span>
            </>
          );
          return onToggle ? (
            <button key={f.path} className={`nc-item${checked ? ' selected' : ''}`} role="option" aria-selected={checked} onClick={() => onToggle(f)}>
              {cells}
            </button>
          ) : (
            <div key={f.path} className="nc-item passive">
              {cells}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Dateiauswahl aus der verbundenen Nextcloud (Mehrfachauswahl, auch über Ordner hinweg) */
export function NextcloudFilePicker({ onPick, onClose }: { onPick: (files: NextcloudFileDTO[]) => void; onClose: () => void }) {
  const { t } = useTranslation();
  const [dir, setDir] = useState('/');
  const [selected, setSelected] = useState<Map<string, NextcloudFileDTO>>(new Map());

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
      <NextcloudBrowser dir={dir} setDir={setDir} title={t('ncPicker.title')} selected={selected} onToggle={toggle} />
    </Dialog>
  );
}

/** Zielordner in der Nextcloud wählen (Anhänge speichern) */
export function NextcloudFolderPicker({
  initial,
  busy,
  onPick,
  onClose,
}: {
  initial: string;
  busy: boolean;
  onPick: (folder: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [dir, setDir] = useState(initial);
  const { isSuccess, isError } = useNextcloudFiles(dir);

  // Der gemerkte Ordner wurde inzwischen gelöscht oder umbenannt
  useEffect(() => {
    if (isError && dir === initial && dir !== '/') setDir('/');
  }, [isError, dir, initial]);

  return (
    <Dialog
      wide
      title={t('ncPicker.folderTitle')}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={!isSuccess || busy} onClick={() => onPick(dir)}>
            {busy && <Spinner />} {t('ncPicker.saveHere')}
          </button>
        </>
      }
    >
      <NextcloudBrowser dir={dir} setDir={setDir} title={t('ncPicker.folderTitle')} />
    </Dialog>
  );
}
