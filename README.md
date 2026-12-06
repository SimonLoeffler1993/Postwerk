# Postwerk

**Selbst gehosteter Web-Mailer fürs Homelab.** Klassisch über IMAP/SMTP, zukunftssicher über JMAP.
Mehrere Benutzer, mehrere Postfächer, installierbar als App (PWA) mit Push-Benachrichtigungen.
Die Oberfläche orientiert sich an bekannten Office-Programmen (Menüband, Ordnerbereich, Lesebereich), hat aber ein eigenes Design.

[![Docker-Image](https://github.com/SimonLoeffler1993/Postwerk/actions/workflows/docker.yml/badge.svg)](https://github.com/SimonLoeffler1993/Postwerk/actions/workflows/docker.yml)

![Postwerk – Posteingang mit Menüband, Ordnerbereich und Lesebereich](docs/screenshots/inbox.png)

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

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/dark.png" alt="Dunkelmodus mit Menüband-Tab Ansicht"><br><sub>Dunkelmodus, Menüband „Ansicht“</sub></td>
    <td width="50%"><img src="docs/screenshots/compose.png" alt="Neue E-Mail verfassen"><br><sub>Verfassen im Lesebereich</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/settings.png" alt="Einstellungen – Darstellung"><br><sub>Einstellungen: Farbschema, Akzentfarbe, Layout</sub></td>
    <td width="50%" align="center">
      <img src="docs/screenshots/mobile.png" alt="Mobile Ansicht – Posteingang" width="45%">
      <img src="docs/screenshots/mobile-read.png" alt="Mobile Ansicht – Nachricht" width="45%"><br>
      <sub>Mobil bzw. als installierte App</sub>
    </td>
  </tr>
</table>

## Installation mit Docker

Ein fertiges Image (amd64 und arm64, z.B. Raspberry Pi) wird bei jedem Merge in den Hauptbranch
automatisch per GitHub Actions gebaut und unter `ghcr.io/simonloeffler1993/postwerk` veröffentlicht.

```bash
mkdir postwerk && cd postwerk
curl -LO https://raw.githubusercontent.com/SimonLoeffler1993/Postwerk/master/docker-compose.yml
curl -L -o .env https://raw.githubusercontent.com/SimonLoeffler1993/Postwerk/master/.env.example   # optional anpassen
docker compose pull
docker compose up -d
```

**Aktualisieren:** `docker compose pull && docker compose up -d`

| Tag | Inhalt |
|---|---|
| `latest` | aktueller Stand des Hauptbranches |
| `sha-<commit>` | ein bestimmter Commit |
| `1.2.3`, `1.2` | veröffentlichte Versionen (Git-Tag `v1.2.3`) |

**Selbst bauen:** Repository klonen, in `docker-compose.yml` den `build:`-Block einkommentieren und
`docker compose up -d --build` ausführen.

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

### Screenshots aktualisieren

Die Bilder in `docs/screenshots/` erzeugt ein Playwright-Skript. Es startet einen eigenen Server mit
leerem Datenverzeichnis und spielt Demo-Mails in GreenMail ein:

```bash
docker compose -f docker-compose.dev.yml up -d greenmail
npx playwright install chromium   # einmalig
npm run build
npm run screenshots
```

### Continuous Integration

`.github/workflows/docker.yml` läuft bei jedem Push und Pull Request auf `main`/`master`:
1. Typprüfung und Unit-Tests
2. Multi-Arch-Build (`linux/amd64`, `linux/arm64`)
3. Push nach `ghcr.io`, außer bei Pull Requests

Nach dem ersten Lauf ist das Paket auf GitHub zunächst **privat**. Unter
*Packages → postwerk → Package settings → Change visibility* lässt es sich öffentlich schalten.
Dann funktioniert `docker compose pull` ohne Anmeldung.

### Aufbau

```
packages/shared   Gemeinsame Typen & Zod-Schemas
apps/server       Fastify-API
  src/mail/         Provider-Schnittstelle, IMAP/SMTP (ImapFlow, Nodemailer), JMAP-Client & -Provider
  src/routes/       REST-Endpunkte, WebSocket
  src/services/     Benutzer, Postfächer, Einstellungen, Uploads
  src/push/         Web Push
apps/web          React-Frontend (Vite, TanStack Query, Zustand, TipTap), Service Worker
scripts/          Screenshot-Skript (Playwright)
docs/screenshots/ Bilder für diese README
.github/workflows CI: Tests + Docker-Image nach ghcr.io
```

Neue Protokolle lassen sich über die Schnittstelle `MailProvider` (`apps/server/src/mail/provider.ts`) ergänzen.

## Lizenz

Noch festzulegen.
