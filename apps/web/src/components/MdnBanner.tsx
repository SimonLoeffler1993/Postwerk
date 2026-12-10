import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, MailCheck } from 'lucide-react';
import type { MessageDTO } from '@postwerk/shared';
import { useAccounts, useMailboxes, useMdnMutation, useMe } from '../api/hooks';
import { toast } from '../store/ui';
import { Spinner } from './primitives';

/**
 * Banner für angeforderte Lesebestätigungen (Disposition-Notification-To).
 * Je nach Einstellung wird gefragt, automatisch gesendet oder still ignoriert.
 */
export function MdnBanner({ accountId, message: m }: { accountId: string; message: MessageDTO }) {
  const { t } = useTranslation();
  const { data: me } = useMe();
  const { data: accounts } = useAccounts();
  const { data: mailboxes } = useMailboxes(accountId);
  const mdn = useMdnMutation(accountId, m.id);
  const handled = useRef(false);

  const account = accounts?.find((a) => a.id === accountId);
  const role = mailboxes?.find((b) => b.id === m.mailboxId)?.role;
  const own = new Set((accounts ?? []).flatMap((a) => [a.email, ...a.identities.map((i) => i.email)]).map((e) => e.toLowerCase()));
  const requester = m.mdnRequestedBy;
  const applicable =
    !!requester &&
    !m.mdnSent &&
    !m.draft &&
    !!account &&
    account.access !== 'read' &&
    !!mailboxes &&
    role !== 'sent' &&
    role !== 'drafts' &&
    !own.has(requester.address.toLowerCase());
  const policy = me?.prefs.mdnResponse ?? 'ask';
  const auto = applicable && (policy === 'never' || (policy === 'always' && !m.mdnSuspicious));

  useEffect(() => {
    if (!auto || handled.current) return;
    handled.current = true;
    mdn.mutate(policy === 'never' ? { action: 'ignore' } : { action: 'send', automatic: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auto]);

  if (!applicable || auto || !requester) return null;

  const respond = (action: 'send' | 'ignore') =>
    mdn.mutate(
      { action },
      {
        onSuccess: () => action === 'send' && toast(t('mdn.sent')),
        onError: (e) => toast((e as Error).message, { kind: 'error' }),
      },
    );
  const who = requester.name ? `${requester.name} <${requester.address}>` : requester.address;

  return (
    <div className="reader-banner">
      {m.mdnSuspicious ? <AlertTriangle size={16} /> : <MailCheck size={16} />}
      <span className="grow">
        {t('mdn.requested', { who })}
        {m.mdnSuspicious && <span className="muted"> {t('mdn.suspicious')}</span>}
      </span>
      {mdn.isPending && <Spinner />}
      <button className="btn small" disabled={mdn.isPending} onClick={() => respond('send')}>
        {t('mdn.send')}
      </button>
      <button className="btn small ghost" disabled={mdn.isPending} onClick={() => respond('ignore')}>
        {t('mdn.ignore')}
      </button>
    </div>
  );
}
