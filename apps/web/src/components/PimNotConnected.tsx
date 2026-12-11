import { useTranslation } from 'react-i18next';
import { CalendarDays } from 'lucide-react';
import { useUi } from '../store/ui';

/** Hinweis für Kalender/Kontakte ohne Quelle (weder Nextcloud noch CalDAV-/CardDAV-Konto) */
export function PimNotConnected() {
  const { t } = useTranslation();
  return (
    <div className="center-fill pim-empty">
      <CalendarDays size={40} strokeWidth={1.5} />
      <h2>{t('pim.notConnected')}</h2>
      <p className="muted">{t('pim.notConnectedHint')}</p>
      <button className="btn primary" onClick={() => useUi.getState().openSettings('pim')}>
        {t('pim.setup')}
      </button>
    </div>
  );
}
