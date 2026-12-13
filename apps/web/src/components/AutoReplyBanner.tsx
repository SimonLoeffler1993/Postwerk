import { useTranslation } from 'react-i18next';
import { Plane } from 'lucide-react';
import type { AccountDTO } from '@postwerk/shared';
import { useAccounts, useSaveAutoReply } from '../api/hooks';
import { toast } from '../store/ui';

/** Erinnert über der Nachrichtenliste daran, dass eine Abwesenheitsnotiz läuft */
export function AutoReplyBanner() {
  const { data: accounts } = useAccounts();
  return accounts?.filter((a) => a.access === 'owner' && a.autoReplyActive).map((a) => <Banner key={a.id} account={a} />);
}

function Banner({ account }: { account: AccountDTO }) {
  const { t } = useTranslation();
  const save = useSaveAutoReply(account.id);
  return (
    <div className="reader-banner auto-reply" role="status">
      <Plane size={16} style={{ flex: 'none' }} />
      <span className="grow">{t('autoReply.banner', { name: account.name })}</span>
      <button
        className="btn small"
        disabled={save.isPending}
        onClick={() => save.mutate(null, { onSuccess: () => toast(t('autoReply.turnedOff')), onError: (e) => toast(e.message, { kind: 'error' }) })}
      >
        {t('autoReply.turnOff')}
      </button>
    </div>
  );
}
