# Postwerk

**Selbst gehosteter Web-Mailer fürs Homelab.** Klassisch über IMAP/SMTP, zukunftssicher über JMAP.
Mehrere Benutzer, mehrere Postfächer, installierbar als App (PWA) mit Push-Benachrichtigungen.
Die Oberfläche orientiert sich an bekannten Office-Programmen (Menüband, Ordnerbereich, Lesebereich), hat aber ein eigenes Design.

## Funktionen

- **Protokolle:** IMAP + SMTP (TLS/STARTTLS, auch selbstsignierte Zertifikate) sowie JMAP (RFC 8620/8621)
- **Mehrbenutzer:** Admin legt Benutzer an, optional mit Selbstregistrierung. Jeder Benutzer hat beliebig viele Postfächer.
- **Echtzeit:** IMAP IDLE und JMAP EventSource. Neue Mails erscheinen ohne Neuladen (WebSocket).
- **Push:** Web Push (VAPID) auch bei geschlossener App, mit App-Badge
- **PWA:** installierbar auf Desktop und Smartphone, Offline-App-Shell
- **Mail:**
  - Ordnerbaum mit Ungelesen-Zählern, Favoriten
  - Suche, Filter (Ungelesen/Gekennzeichnet)
  - Mehrfachauswahl, Drag & Drop zum Verschieben, Kontextmenüs
  - Verfassen mit Rich-Text, Anhängen (Drag & Drop, eingefügte Bilder) und Entwürfen (Auto-Speichern)
  - Identitäten und Signaturen
  - Antworten, Allen antworten, Weiterleiten (inkl. Anhänge)
- **Datenschutz:**
  - HTML-Mails werden bereinigt und in einer Sandbox ohne Skripte angezeigt.
  - Externe Bilder sind standardmäßig blockiert und laufen nur über einen Proxy mit SSRF-Schutz.
- **Sicherheit:**
  - Postfach-Passwörter sind mit AES-256-GCM verschlüsselt.
  - Benutzerpasswörter werden mit scrypt gehasht.
  - CSRF-Schutz, Rate-Limiting, strikte Content-Security-Policy
- **Bedienung:**
  - Hell/Dunkel/System, 8 Akzentfarben + eigene Farbe, kompakte Ansicht
  - Lesebereich rechts, unten oder aus
  - Tastenkürzel (`?`), Deutsch/Englisch, mobile Ansicht

## Installation mit Docker

```bash
git clone <dieses-repo> postwerk && cd postwerk
cp .env.example .env          # optional anpassen
docker compose up -d --build
```

Danach `http://<server>:8080` öffnen und das **Administrator-Konto** anlegen. Anschließend über
*Einstellungen → Postfächer → Postfach hinzufügen* die Mailkonten verbinden. „Automatisch erkennen“
sucht die Server über JMAP-Discovery, Autoconfig, die Thunderbird-Datenbank und DNS-SRV.

### Umgebungsvariablen

| Variable             | Standard                | Beschreibung |
|----------------------|-------------------------|--------------|
| `APP_SECRET`         | *(automatisch)*         | Schlüssel für die Verschlüsselung der Postfach-Zugangsdaten. Fehlt er, wird `/data/secret.key` erzeugt. **Sichern!** |
| `PUBLIC_URL`         | `http://localhost:8080` | Öffentliche Adresse (Cookies, Push) |
| `PUID` / `PGID`      | `1000`                  | Besitzer der Dateien in `./data` |
| `TZ`                 | `Europe/Berlin`         | Zeitzone |
| `ALLOW_REGISTRATION` | `false`                 | Startwert für die Selbstregistrierung (später in den Einstellungen umschaltbar) |
| `MAX_UPLOAD_MB`      | `25`                    | Maximale Größe pro Anhang |
| `AUTOCONFIG_ISPDB`   | `true`                  | Thunderbird-ISPDB für die Server-Erkennung abfragen (sendet nur die Domain) |
| `PROXY_ALLOW_PRIVATE`| `false`                 | Bild-Proxy darf private IP-Bereiche abrufen |
| `TRUST_PROXY`        | `true`                  | `X-Forwarded-*`-Header des Reverse Proxys vertrauen |
| `LOG_LEVEL`          | `info`                  | `debug`, `info`, `warn`, `error` |

### Daten & Backup

Alles liegt in `./data`:
- `postwerk.db`: SQLite mit Benutzern, Postfach-Einstellungen und Push-Abos
- `secret.key`: nur wenn kein `APP_SECRET` gesetzt ist
- `uploads/`: temporäre Anhänge

Die E-Mails selbst bleiben auf dem Mailserver.

## HTTPS / Reverse Proxy

Die App-Installation (PWA) und Push-Benachrichtigungen funktionieren nur über **HTTPS** (Ausnahme: `localhost`).
WebSockets müssen durchgereicht werden (`/api/ws`).

**Caddy**

```caddy
mail.example.home {
    reverse_proxy postwerk:8080
}
```

**Traefik (Labels in docker-compose.yml)**

```yaml
    labels:
      - traefik.enable=true
      - traefik.http.routers.postwerk.rule=Host(`mail.example.home`)
      - traefik.http.routers.postwerk.entrypoints=websecure
      - traefik.http.routers.postwerk.tls.certresolver=letsencrypt
      - traefik.http.services.postwerk.loadbalancer.server.port=8080
```

**Nginx Proxy Manager:** Proxy-Host auf `postwerk:8080` anlegen und **„Websockets Support“** aktivieren.

**nginx**

```nginx
location / {
    proxy_pass http://postwerk:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    client_max_body_size 60m;
}
```

## Als App installieren

- **Desktop (Chrome/Edge):** Installieren-Symbol in der Adressleiste oder *Einstellungen → Benachrichtigungen → Jetzt installieren*
- **Android:** Browser-Menü → *App installieren*
- **iOS/iPadOS (ab 16.4):** Teilen → *Zum Home-Bildschirm*. Push funktioniert dort nur in der installierten App.

Danach unter *Einstellungen → Benachrichtigungen* Push auf dem jeweiligen Gerät aktivieren.

## Entwicklung

Voraussetzung: Node.js ≥ 24.

```bash
npm install
npm run dev            # Server auf :8080 (tsx watch) + Vite auf :5173 (mit Proxy)
npm run typecheck
npm test               # Unit-Tests
npm run build          # Produktions-Build (apps/web/dist + apps/server/dist)
```

### Integrationstests mit echten Mailservern

```bash
docker compose -f docker-compose.dev.yml up -d

# IMAP/SMTP gegen GreenMail
IT_IMAP=1 npm test --workspace=@postwerk/server

# JMAP gegen Stalwart (temporäres Admin-Passwort aus dem Log)
IT_JMAP=1 IT_JMAP_PASS='<passwort>' npm test --workspace=@postwerk/server
```

### Aufbau

```
packages/shared   Gemeinsame Typen & Zod-Schemas
apps/server       Fastify-API
  src/mail/         Provider-Schnittstelle, IMAP/SMTP (ImapFlow, Nodemailer), JMAP-Client & -Provider
  src/routes/       REST-Endpunkte, WebSocket
  src/services/     Benutzer, Postfächer, Einstellungen, Uploads
  src/push/         Web Push
apps/web          React-Frontend (Vite, TanStack Query, Zustand, TipTap), Service Worker
```

Neue Protokolle lassen sich über die Schnittstelle `MailProvider` (`apps/server/src/mail/provider.ts`) ergänzen.

## Lizenz

Noch festzulegen.
