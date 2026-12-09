import { useTranslation } from 'react-i18next';
import { CalendarDays, Contact, Mail } from 'lucide-react';
import { NavLink } from 'react-router-dom';

export type AppSection = 'mail' | 'calendar' | 'contacts';

const ITEMS = [
  { section: 'mail', to: '/mail', Icon: Mail },
  { section: 'calendar', to: '/calendar', Icon: CalendarDays },
  { section: 'contacts', to: '/contacts', Icon: Contact },
] as const;

/**
 * Wechsel zwischen Mail, Kalender und Kontakten.
 * `rail`: Leiste unten in der linken Spalte (wie Outlook), `titlebar`: kompakt in der Titelleiste.
 */
export function AppSwitcher({ section, variant, className = '' }: { section: AppSection; variant: 'rail' | 'titlebar'; className?: string }) {
  const { t } = useTranslation();
  const size = variant === 'rail' ? 20 : 18;
  return (
    <nav className={`${variant === 'rail' ? 'app-rail' : 'app-switch'} ${className}`.trim()} aria-label={t('apps.mail')}>
      {ITEMS.map(({ section: s, to, Icon }) => (
        <NavLink key={s} to={to} className={section === s ? 'active' : ''} title={t(`apps.${s}`)} aria-label={t(`apps.${s}`)}>
          <Icon size={size} />
        </NavLink>
      ))}
    </nav>
  );
}
