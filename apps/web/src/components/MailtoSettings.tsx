import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AtSign } from 'lucide-react';
import { canRegisterMailto, detectPlatform, PLATFORMS, registerMailto, type Platform } from '../lib/install';
import { toast } from '../store/ui';

const LINUX_COMMANDS = `grep -l "Postwerk" ~/.local/share/applications/*.desktop
xdg-mime default NAME.desktop x-scheme-handler/mailto`;

/** Anleitung: Postwerk als Programm für mailto:-Links einrichten */
export function MailtoSettings() {
  const { t } = useTranslation();
  const [platform, setPlatform] = useState<Platform>(detectPlatform);

  const register = () => {
    try {
      registerMailto();
      toast(t('mailto.registerAsked'));
    } catch (e) {
      toast((e as Error).message, { kind: 'error' });
    }
  };

  return (
    <>
      <h3>{t('mailto.title')}</h3>
      <div className="settings-section">
        <p className="muted" style={{ marginTop: 0 }}>
          {t('mailto.desc')}
        </p>
        <div className="segmented">
          {PLATFORMS.map((p) => (
            <button key={p} className={platform === p ? 'active' : ''} aria-pressed={platform === p} onClick={() => setPlatform(p)}>
              {t(`mailto.platform_${p}`)}
            </button>
          ))}
        </div>
        {platform === 'mobile' ? (
          <p>{t('mailto.mobile')}</p>
        ) : (
          <>
            <ol className="steps">
              <li>{t('mailto.stepInstall')}</li>
              <li>{t(`mailto.step_${platform}`)}</li>
              <li>{t('mailto.stepAllow')}</li>
            </ol>
            {platform === 'linux' && (
              <>
                <p className="muted">{t('mailto.linuxTerminal')}</p>
                <pre className="command">{LINUX_COMMANDS}</pre>
              </>
            )}
            <p className="muted">{t('mailto.missing')}</p>
          </>
        )}
        {canRegisterMailto() && (
          <>
            <p className="muted">{t('mailto.browserDesc')}</p>
            <button className="btn" onClick={register}>
              <AtSign size={16} /> {t('mailto.register')}
            </button>
          </>
        )}
      </div>
    </>
  );
}
