import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { formatAddress, type AddressDTO, type CalendarDTO, type PimSettings } from '@postwerk/shared';
import { useAccounts } from '../api/hooks';
import { toast, useUi } from '../store/ui';

/** Namen mit Komma in Anführungszeichen, damit die Adressliste eindeutig bleibt */
const quoted = (a: AddressDTO) => (a.name && /[,;"]/.test(a.name) ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : formatAddress(a));

/** Neue Mail an eine Adresse – wechselt in die Mail-Ansicht */
export function useComposeTo() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { data: accounts } = useAccounts();
  return useCallback(
    (to: AddressDTO | AddressDTO[]) => {
      const acc = accounts?.find((a) => a.access !== 'read') ?? accounts?.[0];
      if (!acc) {
        toast(t('contacts.noAccount'), { kind: 'error' });
        return;
      }
      const list = Array.isArray(to) ? to : [to];
      useUi.getState().openCompose({ mode: 'new', accountId: acc.id, to: list.map(quoted).join(', ') });
      navigate(`/mail/${encodeURIComponent(acc.id)}`);
    },
    [accounts, navigate, t],
  );
}

/** Kontakt-Editor mit vorbelegten Werten öffnen (z.B. Absender speichern) */
export function contactNewUrl(book: string, prefill: { name?: string; email?: string } = {}) {
  const q = new URLSearchParams();
  if (prefill.name) q.set('name', prefill.name);
  if (prefill.email) q.set('email', prefill.email);
  const qs = q.toString();
  return `/contacts/${encodeURIComponent(book)}/new${qs ? `?${qs}` : ''}`;
}

/** Kalender für neue Termine: Einstellung oder erster beschreibbarer (wie `defaultCalendarId` im Server) */
export function defaultCalendarOf(calendars: CalendarDTO[] | undefined, settings: PimSettings | undefined): CalendarDTO | undefined {
  const writable = calendars?.filter((c) => !c.readOnly) ?? [];
  return writable.find((c) => c.id === settings?.defaultCalendar) ?? writable[0];
}

/** Name eines Kalenders bzw. Adressbuchs, bei mehreren Quellen mit Quelle: "Persönlich (Nextcloud)" */
export function sourceLabel(item: { name: string; source: string }, all: { source: string }[]): string {
  return all.some((x) => x.source !== item.source) ? `${item.name} (${item.source})` : item.name;
}

/** Kalender bzw. Adressbücher nach Quelle gruppieren (Reihenfolge der Quellen bleibt erhalten) */
export function groupBySource<T extends { source: string }>(list: T[]): [string, T[]][] {
  const groups = new Map<string, T[]>();
  for (const x of list) groups.set(x.source, [...(groups.get(x.source) ?? []), x]);
  return [...groups];
}
