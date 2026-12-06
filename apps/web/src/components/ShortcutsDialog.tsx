import { useTranslation } from 'react-i18next';
import { useUi } from '../store/ui';
import { Dialog } from './primitives';

const SHORTCUTS: [string[], string][] = [
  [['N'], 'new'],
  [['R'], 'reply'],
  [['Shift', 'R'], 'replyAll'],
  [['F'], 'forward'],
  [['Entf'], 'delete'],
  [['J', '↓'], 'next'],
  [['K', '↑'], 'prev'],
  [['U'], 'read'],
  [['I'], 'flag'],
  [['/'], 'search'],
  [['Strg', 'Enter'], 'send'],
  [['Esc'], 'escape'],
];

export function ShortcutsDialog() {
  const { t } = useTranslation();
  const open = useUi((s) => s.shortcutsOpen);
  const setOpen = useUi((s) => s.setShortcutsOpen);
  if (!open) return null;
  return (
    <Dialog title={t('shortcuts.title')} onClose={() => setOpen(false)}>
      <table className="simple">
        <tbody>
          {SHORTCUTS.map(([keysList, label]) => (
            <tr key={label}>
              <td>{t(`shortcuts.${label}`)}</td>
              <td style={{ textAlign: 'right' }}>
                {keysList.map((k, i) => (
                  <span key={k}>
                    {i > 0 && (keysList.length === 2 && ['↓', '↑'].includes(k) ? ' / ' : ' + ')}
                    <span className="kbd">{k}</span>
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Dialog>
  );
}
