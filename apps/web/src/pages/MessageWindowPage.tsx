import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useMessage } from '../api/hooks';
import { useMailRoute } from '../lib/mail';
import { ReadingPane } from '../components/ReadingPane';
import { SettingsDialog } from '../components/SettingsDialog';

/**
 * Eine einzelne Nachricht in eigenem Fenster (per Doppelklick aus der Liste geöffnet).
 * Ohne Titelleiste, Ribbon und Ordnerleiste; Antworten/Weiterleiten öffnet den Editor im Fenster.
 */
export function MessageWindowPage() {
  const { t } = useTranslation();
  const { accountId, messageId, messageKey } = useMailRoute();
  const { data: m } = useMessage(accountId, messageId);

  useEffect(() => {
    document.title = m ? m.subject || t('common.noSubject') : 'Postwerk';
  }, [m, t]);

  // Nach Löschen/Archivieren/Verschieben wechselt die Route weg von der Nachricht → Fenster schließen
  const initial = useRef(messageKey);
  useEffect(() => {
    if (messageKey !== initial.current) window.close();
  }, [messageKey]);

  return (
    <div className="app message-window">
      <section className="panel reader-panel" aria-label="Lesebereich">
        <ReadingPane />
      </section>
      <SettingsDialog />
    </div>
  );
}
