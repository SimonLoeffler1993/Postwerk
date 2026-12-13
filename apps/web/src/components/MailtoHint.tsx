import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AtSign } from 'lucide-react';
import { detectPlatform, isStandalone } from '../lib/install';
import { useUi } from '../store/ui';

const KEY = 'pw.mailtoHint';

/** Einmaliger Hinweis in der installierten App: mailto:-Links muss man im System selbst zuordnen */
export function MailtoHint() {
  const { t } = useTranslation();
  const openSettings = useUi((s) => s.openSettings);
  const [visible, setVisible] = useState(() => isStandalone() && detectPlatform() !== 'mobile' && !localStorage.getItem(KEY));
  if (!visible) return null;
  const dismiss = () => {
    localStorage.setItem(KEY, '1');
    setVisible(false);
  };
  return (
    <div className="reader-banner list-hint" role="status">
      <AtSign size={16} style={{ flex: 'none' }} />
      <span className="grow">{t('mailto.banner')}</span>
      <div className="actions">
        <button
          className="btn small"
          onClick={() => {
            dismiss();
            openSettings('install');
          }}
        >
          {t('mailto.howTo')}
        </button>
        <button className="btn ghost small" onClick={dismiss}>
          {t('mailto.dismiss')}
        </button>
      </div>
    </div>
  );
}
