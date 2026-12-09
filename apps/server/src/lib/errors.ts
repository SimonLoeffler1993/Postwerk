export class HttpError extends Error {
  constructor(
    public statusCode: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export const notFound = (what = 'Nicht gefunden') => new HttpError(404, what, 'not_found');
export const badRequest = (msg: string) => new HttpError(400, msg, 'bad_request');
export const forbidden = (msg = 'Keine Berechtigung') => new HttpError(403, msg, 'forbidden');
export const unauthorized = (msg = 'Nicht angemeldet') => new HttpError(401, msg, 'unauthorized');

/** Fehler eines Mailservers in eine verständliche Meldung übersetzen */
export function mailServerError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const e = err as {
    message?: string;
    responseText?: string;
    authenticationFailed?: boolean;
    code?: string;
    responseCode?: number;
    cause?: { code?: string; message?: string };
  };
  const text = e?.responseText || e?.message || String(err);
  // fetch (JMAP) verpackt Netzwerkfehler: TypeError('fetch failed', { cause: { code } })
  const code = e?.code ?? e?.cause?.code;
  if (
    e?.authenticationFailed ||
    code === 'EAUTH' ||
    e?.responseCode === 535 ||
    /AUTHENTICATIONFAILED|Invalid credentials|authentication failed/i.test(text)
  ) {
    return new HttpError(
      502,
      'Anmeldung am Mailserver fehlgeschlagen – Benutzername oder Passwort prüfen.',
      'mail_auth',
    );
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN')
    return new HttpError(502, 'Mailserver nicht gefunden (DNS).', 'mail_dns');
  if (code === 'ECONNREFUSED') return new HttpError(502, 'Verbindung zum Mailserver abgelehnt.', 'mail_conn');
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ECONNABORTED' ||
    code === 'UND_ERR_SOCKET' ||
    /^terminated$|socket hang up|other side closed/i.test(text)
  ) {
    return new HttpError(502, 'Verbindung zum Mailserver unterbrochen.', 'mail_conn');
  }
  if (code === 'ETIMEDOUT' || code === 'ETIMEOUT' || code === 'ETIMEDOUTCONNECT' || code === 'UND_ERR_CONNECT_TIMEOUT')
    return new HttpError(504, 'Zeitüberschreitung beim Mailserver.', 'mail_timeout');
  if (/self[- ]signed|certificate|UNABLE_TO_VERIFY/i.test(text) || /CERT/.test(code ?? '')) {
    return new HttpError(
      502,
      'TLS-Zertifikat des Mailservers ist ungültig (ggf. „Selbstsignierte Zertifikate erlauben“ aktivieren).',
      'mail_tls',
    );
  }
  return new HttpError(502, `Mailserver-Fehler: ${text}`, 'mail_error');
}
