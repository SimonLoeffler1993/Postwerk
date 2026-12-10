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

/** IMAP-Antwortcodes (RFC 5530, RFC 7889) – Ursache auf Deutsch, Servertext in Klammern */
const IMAP_CODES: [RegExp, number, string, string][] = [
  [/^(OVERQUOTA)$/, 507, 'Das Postfach ist voll (Speicherkontingent erreicht).', 'mail_quota'],
  [/^(TOOBIG|LIMIT|APPENDLIMIT)$/, 413, 'Die Nachricht ist für den Mailserver zu groß.', 'mail_too_large'],
  [/^(NOPERM|NOPERMISSION)$/, 403, 'Keine Berechtigung für diesen Ordner auf dem Mailserver.', 'mail_perm'],
  [/^(TRYCREATE|NONEXISTENT)$/, 404, 'Der Ordner existiert auf dem Mailserver nicht.', 'mail_folder'],
  [/^(INUSE)$/, 503, 'Der Ordner wird gerade von einem anderen Programm verwendet – bitte gleich noch einmal versuchen.', 'mail_busy'],
  [/^(SERVERBUG|UNAVAILABLE)$/, 502, 'Der Mailserver hat einen internen Fehler gemeldet.', 'mail_error'],
];

function imapResponseError(serverCode: string | undefined, text: string): HttpError | null {
  const code = (serverCode || /\[([A-Z-]+)[\] ]/.exec(text)?.[1] || '').toUpperCase();
  if (!code) return null;
  const hit = IMAP_CODES.find(([re]) => re.test(code));
  if (!hit) return null;
  const detail = text.replace(/^Command failed$/i, '').trim();
  return new HttpError(hit[1], detail ? `${hit[2]} (Server: ${detail})` : hit[2], hit[3]);
}

/** Fehler eines Mailservers in eine verständliche Meldung übersetzen */
export function mailServerError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const e = err as {
    message?: string;
    responseText?: string;
    authenticationFailed?: boolean;
    code?: string;
    responseCode?: number;
    serverResponseCode?: string;
    cause?: { code?: string; message?: string };
  };
  const text = e?.responseText || e?.message || String(err);
  const imap = imapResponseError(e?.serverResponseCode, text);
  if (imap) return imap;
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
