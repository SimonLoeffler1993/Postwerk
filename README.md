# Postwerk

**Selbst gehosteter Web-Mailer fürs Homelab.** Klassisch über IMAP/SMTP, zukunftssicher über JMAP, dazu Exchange ActiveSync.
Mehrere Benutzer, mehrere Postfächer, Team-Postfächer, installierbar als App (PWA) mit Push-Benachrichtigungen.
Die Oberfläche orientiert sich an bekannten Office-Programmen (Menüband, Ordnerbereich, Lesebereich), hat aber ein eigenes Design.

[![Docker-Image](https://github.com/SimonLoeffler1993/Postwerk/actions/workflows/docker.yml/badge.svg)](https://github.com/SimonLoeffler1993/Postwerk/actions/workflows/docker.yml)

![Postwerk – Posteingang mit Menüband, Ordnerbereich und Lesebereich](docs/screenshots/inbox.png)

## Funktionen

- **Protokolle:**
  - IMAP + SMTP (TLS/STARTTLS, auch selbstsignierte Zertifikate)
  - JMAP (RFC 8620/8621)
  - Exchange ActiveSync 14.x/16.x (Exchange, grommunio, Kopano, Zimbra, SOGo …)
- **Mehrbenutzer:** Admin legt Benutzer an, optional mit Selbstregistrierung. Jeder Benutzer hat beliebig viele Postfächer.
- **Team-Postfächer:** Ein Postfach wird einmal eingerichtet und für Gruppen freigegeben, mit *Lesen* oder *Vollzugriff* ([mehr](#team-postfächer--freigaben)).
- **Server-Freigaben:** Freigegebene und öffentliche IMAP-Ordner (Namespaces, ACL) sowie freigegebene JMAP-Konten erscheinen unter „Freigegeben“.
- **Echtzeit:** IMAP IDLE, JMAP EventSource und ActiveSync Ping. Neue Mails erscheinen ohne Neuladen (WebSocket).
- **Push:** Web Push (VAPID) auch bei geschlossener App, mit App-Badge
- **PWA:** installierbar auf Desktop und Smartphone, Offline-App-Shell
- **Mail:**
  - Ordnerbaum mit Ungelesen-Zählern, Favoriten
  - Suche im Ordner, im ganzen Postfach oder über alle Postfächer, mit Suchfiltern ([mehr](#suche)); Filter (Ungelesen/Gekennzeichnet)
  - Mehrfachauswahl, Drag & Drop zum Verschieben, Kontextmenüs
  - Verfassen mit Rich-Text, Anhängen (Drag & Drop, eingefügte Bilder) und Entwürfen (Auto-Speichern)
  - Große Anhänge als Nextcloud-Freigabelink, mit Ablaufdatum, Passwort und Leserechten ([mehr](#nextcloud-freigaben))
  - Empfangene Anhänge herunterladen oder direkt in der eigenen Nextcloud speichern ([mehr](#nextcloud-freigaben))
  - Identitäten und mehrere Signaturen pro Postfach, mit Standard-Signatur und Auswahl beim Verfassen
  - Abwesenheitsassistent pro Postfach, unabhängig vom Mailserver ([mehr](#abwesenheitsassistent))
  - Antworten, Allen antworten, Weiterleiten (inkl. Anhänge)
- **Kalender & Kontakte** aus der eigenen Nextcloud und beliebigen CalDAV-/CardDAV-Servern ([mehr](#kalender--kontakte)):
  - Monats-, Wochen-, Tages- und Listenansicht, Serientermine, Erinnerungen
  - Teilnehmer einladen und Einladungen direkt in der Mail annehmen oder ablehnen
  - Adressbuch mit Autovervollständigung im Empfängerfeld, Absender als Kontakt speichern
- **Datenschutz:**
  - HTML-Mails werden bereinigt und in einer Sandbox ohne Skripte angezeigt.
  - Adressvorschläge aus OpenStreetMap laufen über den Server und sind abschaltbar (`GEOCODER_URL=off`).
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
  <tr>
    <td width="50%"><img src="docs/screenshots/share.png" alt="Postfach für eine Gruppe freigeben"><br><sub>Postfach für die Gruppe „Support“ freigeben</sub></td>
    <td width="50%"><img src="docs/screenshots/team.png" alt="Team-Postfach aus Sicht eines Gruppenmitglieds"><br><sub>Dasselbe Postfach aus Sicht eines Teammitglieds</sub></td>
  </tr>
</table>

## Installation mit Docker

Ein fertiges Image (amd64 und arm64, z.B. Raspberry Pi) wird bei jedem Merge in den Hauptbranch
automatisch per GitHub Actions gebaut und unter `ghcr.io/simonloeffler1993/postwerk` veröffentlicht.

> **Compose-Assistent:** Unter **https://simonloeffler1993.github.io/Postwerk/** lässt sich die
> `docker-compose.yml` Schritt für Schritt zusammenstellen: Port, Datenverzeichnis, Reverse Proxy
> (Traefik, Caddy, Nginx Proxy Manager), Schlüssel und Optionen. Die Einstellungen stehen wahlweise in der
> Compose-Datei oder in einer separaten `.env`. Alles läuft im Browser, es wird nichts übertragen.

Oder manuell:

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
| `MAX_CLOUD_UPLOAD_MB`| `2048`                  | Maximale Dateigröße für Nextcloud-Links (nur für Benutzer mit verbundener Nextcloud) |
| `AUTOCONFIG_ISPDB`   | `true`                  | Thunderbird-ISPDB für die Server-Erkennung abfragen (sendet nur die Domain) |
| `GEOCODER_URL`       | `https://photon.komoot.io` | Photon-Server für Adressvorschläge im Termin, `off` schaltet sie ab ([mehr](#adressvorschläge)) |
| `PROXY_ALLOW_PRIVATE`| `false`                 | Bild-Proxy darf private IP-Bereiche abrufen |
| `TRUST_PROXY`        | `true`                  | `X-Forwarded-*`-Header des direkt vorgeschalteten Reverse Proxys vertrauen. Ohne Proxy auf `false` setzen, bei mehreren Proxys hintereinander deren IPs/Netze angeben (z.B. `172.18.0.0/16,10.0.0.5`) |
| `SESSION_DAYS`       | `30`                    | Gültigkeit einer Anmeldung in Tagen |
| `LOG_LEVEL`          | `info`                  | `debug`, `info`, `warn`, `error` |

### Daten & Backup

Alles liegt in `./data`:
- `postwerk.db`: SQLite mit Benutzern, Gruppen, Postfach-Einstellungen, Push-Abos und dem ActiveSync-Cache
- `secret.key`: nur wenn kein `APP_SECRET` gesetzt ist
- `uploads/`: temporäre Anhänge (auch Dateien, die beim Senden in die Nextcloud geladen werden)

Die E-Mails selbst bleiben auf dem Mailserver.

Beim Start bringt Postwerk die Datenbank automatisch auf den neuesten Stand. Vor einem Update
empfiehlt sich trotzdem eine Sicherung von `postwerk.db`. Datenbanken älterer Versionen werden dabei
einmalig in die Prisma-Migrationen übernommen; die Tabellen werden umgebaut, die Daten bleiben erhalten.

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

`client_max_body_size` (bzw. das Upload-Limit anderer Proxys) muss mindestens `MAX_UPLOAD_MB` betragen. Wird
die Nextcloud-Anbindung genutzt, muss es bis `MAX_CLOUD_UPLOAD_MB` reichen, z.B. `client_max_body_size 2g;`.

## Team-Postfächer & Freigaben

**Team-Postfächer (in Postwerk):**
1. Ein Admin legt unter *Einstellungen → Gruppen* Gruppen an und ordnet Benutzer zu.
2. Der Besitzer eines Postfachs gibt es in dessen Einstellungen unter *Freigabe* für eine oder mehrere Gruppen frei.
3. Die Mitglieder sehen das Postfach unter **Team-Postfächer**. Das Passwort erfahren sie nicht.

| Recht | erlaubt |
|---|---|
| **Lesen** | lesen, Anhänge öffnen, als gelesen/ungelesen markieren |
| **Vollzugriff** | zusätzlich senden (mit den Identitäten des Postfachs), Entwürfe, verschieben, löschen, kennzeichnen, Ordner verwalten |

Hat ein Benutzer über mehrere Gruppen Zugriff, gilt das höchste Recht. Nur der Besitzer darf das
Postfach bearbeiten, löschen und freigeben. Admins verwalten Gruppen, sehen aber keine fremden Postfächer.
Der Gelesen-Status liegt auf dem Mailserver und ist deshalb für alle Mitglieder gemeinsam.
Neue Mails und Push-Benachrichtigungen erreichen alle Mitglieder. Postwerk hält dafür pro Postfach nur eine Verbindung.

**Server-Freigaben (vom Mailserver):**
- **IMAP:** Ordner aus den Namespaces *Other Users* und *Shared* (RFC 2342), z.B. bei Dovecot, Stalwart oder Cyrus,
  erscheinen unter „Freigegeben“ bzw. „Öffentliche Ordner“, gruppiert nach Besitzer.
  Unterstützt der Server ACL (RFC 4314), werden Ordner ohne Schreibrecht als schreibgeschützt markiert.
- **JMAP:** Weitere Mail-Konten der Session (`isPersonal: false`) erscheinen als eigener Ordnerbaum.
  Verschieben zwischen eigenem und freigegebenem Konto ist möglich.

## Abwesenheitsassistent

Der Besitzer eines Postfachs richtet die Abwesenheitsnotiz in dessen Einstellungen (*Einstellungen → Postfächer*) ein:
Text, optional Betreff, Beginn und Ende. Postwerk antwortet selbst, bei IMAP, JMAP und ActiveSync gleich.
Niemand muss angemeldet sein, nur der Container muss laufen. Nach einem Neustart werden zwischenzeitlich
eingegangene Mails nachträglich beantwortet, solange die Abwesenheit noch läuft.

- Jeder Absender bekommt **eine Antwort pro Abwesenheit**. Wiedereinschalten oder ein anderer Beginn zählt als neue Abwesenheit.
- Mails von vor dem Einschalten bleiben unbeantwortet.
- Keine Antwort bekommen Newsletter, Verteiler, automatische Mails, `noreply`-Adressen, erkannter Spam und Absender mit
  fehlgeschlagener DMARC-Prüfung.
- Eine Adresse des Postfachs muss in *An* oder *Cc* stehen. **Aliasse** deshalb als Identität anlegen.
- Die Antworten liegen nicht in „Gesendet“.

Eine Abwesenheitsnotiz auf dem Mailserver (Sieve, Exchange) sollte ausgeschaltet sein, sonst antworten beide.

## Nextcloud-Freigaben

Jeder Benutzer kann unter **Einstellungen → Nextcloud** seine Nextcloud verbinden. Die Anmeldung läuft über den
Nextcloud-Login (Login Flow v2) in einem neuen Fenster. Postwerk erhält dabei ein eigenes App-Passwort, das verschlüsselt
gespeichert und beim Trennen wieder widerrufen wird. Das eigene Nextcloud-Passwort sieht Postwerk nie.

- **Automatisch als Link:** Anhänge über dem Schwellenwert (Standard 10 MB) werden im Verfassen-Fenster als
  *Nextcloud-Link* markiert. Pro Datei lässt sich das umschalten. Dateien über `MAX_UPLOAD_MB` können nur als Link
  versendet werden.
- **Beim Senden** lädt Postwerk die Dateien nach `{Ordner}/{Datum}/` (Standard `/Postwerk-Anhänge`), erstellt je
  Datei einen öffentlichen Freigabelink und fügt die Links vor der Signatur in die Mail ein. Schlägt das fehl, wird
  die Mail nicht gesendet, und bereits angelegte Freigaben werden wieder entfernt.
- **Freigabe-Voreinstellungen:** Berechtigung (*Nur lesen* oder *Lesen & ändern*), Download verbergen, Ablauf nach
  X Tagen oder nie, kein oder automatisch generiertes Passwort (steht dann in der Mail) und eine Notiz für die
  Freigabeseite. Im Verfassen-Fenster lassen sich die Optionen über „Freigabe-Optionen“ für eine einzelne Mail ändern.
- Erzwingt der Nextcloud-Administrator Passwörter oder eine maximale Ablaufzeit, übernimmt Postwerk diese Vorgaben
  und sperrt die betroffenen Felder.
- In Entwürfen steht nur ein Platzhalter; hochgeladen wird erst beim Senden.
- **Empfangene Anhänge speichern:** Das Download-Symbol am Anhang fragt bei verbundener Nextcloud, ob die Datei auf
  dem Gerät oder in einem Nextcloud-Ordner gespeichert wird. „Alle in Nextcloud speichern“ legt alle Anhänge zusammen ab. Vorhandene Dateien werden nicht überschrieben; bei gleichem
  Namen entsteht z.B. `Rechnung (2).pdf`.
- Nextcloud-Instanzen im LAN und selbstsignierte Zertifikate (Option in den Einstellungen) werden unterstützt.

## Kalender & Kontakte

Oben links neben dem Logo liegen die Bereiche **Kalender** und **Kontakte**. Postwerk liest und schreibt direkt per
CalDAV/CardDAV, es gibt keine eigene Kopie der Daten. Änderungen sind sofort auf dem Server und allen anderen
synchronisierten Geräten zu sehen.

- **Nextcloud:** Nach dem Verbinden (Einstellungen → Nextcloud) stehen Kalender und Kontakte automatisch zur
  Verfügung. Eine zusätzliche Anmeldung ist nicht nötig; das App-Passwort aus dem Nextcloud-Login gilt auch hier.
- **Weitere CalDAV-/CardDAV-Konten:** Unter **Einstellungen → Kalender & Kontakte** lassen sich beliebig viele
  weitere Server hinzufügen, z.B. Radicale, Baïkal, mailbox.org, iCloud oder Fastmail. Nötig sind nur Server-Adresse,
  Benutzername und (App-)Passwort; Kalender und Adressbücher findet Postwerk selbst (`/.well-known/caldav`,
  `current-user-principal`, Home-Sets). Die direkte Adresse eines einzelnen Kalenders oder Adressbuchs funktioniert
  ebenfalls. Das Passwort wird verschlüsselt gespeichert.
- Alle Quellen erscheinen zusammen und sind in der Seitenleiste nach Quelle gruppiert. Termine lassen sich auch in
  einen Kalender eines anderen Servers verschieben. Ist ein Server nicht erreichbar, bleiben die übrigen nutzbar.

- **Kalender:**
  - Alle eigenen und geteilten Kalender mit Termin-Komponente werden angezeigt. Geteilte Kalender ohne Schreibrecht
    sind nur lesbar. Einzelne Kalender lassen sich ausblenden.
  - Bei mehreren Kalendern legt der Stern in der Seitenleiste (oder Einstellungen → Kalender & Kontakte) den
    Standardkalender für neue Termine und angenommene Einladungen fest.
  - Termine mit Wiederholung (täglich, wöchentlich mit Wochentagen, monatlich, jährlich; Ende am Datum oder nach N
    Terminen) und Erinnerung. Bei Serien lässt sich ein einzelner Termin oder die ganze Serie ändern bzw. löschen.
  - Termine werden mit der Zeitzone des Browsers gespeichert. Komplexere Wiederholungsregeln und unbekannte
    Eigenschaften aus anderen Programmen bleiben beim Bearbeiten erhalten.
  - <a id="adressvorschläge"></a>Das Feld *Ort* schlägt beim Tippen frühere Orte, Anschriften aus den Kontakten und
    Adressen aus OpenStreetMap vor. Für letztere fragt der Postwerk-Server einen
    [Photon](https://github.com/komoot/photon)-Server ab, der nur den eingetippten Text und die IP des Postwerk-Servers
    sieht. Der voreingestellte öffentliche Server ist nur für gelegentliche Suchen gedacht; bei vielen Benutzern bitte
    mit `GEOCODER_URL` einen eigenen angeben.
- **Einladungen:**
  - Hat ein Termin Teilnehmer, verschickt Postwerk die Einladung über das gewählte Postfach (iMIP, `METHOD:REQUEST`).
    Bei Änderungen geht ein Update raus, beim Löschen bzw. Entfernen von Teilnehmern eine Absage. Die Nextcloud
    verschickt in diesem Fall keine eigenen Einladungen (`SCHEDULE-AGENT=CLIENT`).
  - Eingehende Einladungen zeigen in der Leseansicht einen Banner mit *Annehmen*, *Vorläufig* und *Ablehnen*. Der
    Termin wird im gewählten Kalender gespeichert, und die Antwort geht an den Organisator. Absagen lassen sich aus
    dem Kalender entfernen, Antworten von Teilnehmern übernehmen. Überschneidungen werden angezeigt.
- **Kontakte:**
  - Adressbücher mit Suche, Kontaktgruppen als Filter und Bearbeitung von Name, Firma, E-Mail-Adressen,
    Telefonnummern, Anschriften, Geburtstag, Website und Notiz.
  - Das Empfängerfeld schlägt Kontakte aus allen Adressbüchern vor.
  - Ein Klick auf den Absender einer Mail bietet *Als Kontakt speichern* bzw. *Kontakt anzeigen*.
- Standardkalender, Standard-Adressbuch und Standard-Erinnerung lassen sich unter **Einstellungen → Kalender &
  Kontakte** festlegen.

## Exchange ActiveSync

Postwerk spricht ActiveSync als Client: Protokollversion 16.1, 16.0, 14.1 oder 14.0, je nachdem, was der Server anbietet.

- **Server-Adresse:** Hostname oder vollständige URL, z.B. `mail.example.com` oder
  `https://mail.example.com/Microsoft-Server-ActiveSync`. Die Autokonfiguration versucht Autodiscover und typische Hosts.
- **Benutzername:** meist die E-Mail-Adresse (UPN) oder `DOMÄNE\benutzer`
- **Anmeldung:** Basic Auth (Benutzername/Passwort) muss auf dem Server erlaubt sein. Exchange Online akzeptiert nur
  noch OAuth. Ein Zugriffstoken lässt sich als *Bearer-Token* hinterlegen, wird aber nicht automatisch erneuert.
- **Entwürfe** werden erst ab ActiveSync 16 auf dem Server gespeichert. Bei 14.x ist „Entwurf speichern“ ausgeblendet.
- **Geräte-Richtlinien:** Postwerk meldet sich als Gerät „Postwerk“ an und bestätigt die Richtlinien des Servers,
  setzt sie aber nicht um. Fernlöschen wird ignoriert. Erfordert der Server eine Gerätefreigabe, muss ein Admin sie dort erteilen.
- **Cache:** Nachrichtenlisten liegen in der Postwerk-Datenbank zwischen (`eas_*`-Tabellen).
  Die Suche fragt zusätzlich den Server (Volltext, höchstens 300 Treffer). Unterstützt er das nicht, durchsucht Postwerk
  nur diesen Cache (Betreff, Absender, Empfänger, Textanfang) und weist darauf hin.
  Beim ersten Öffnen großer Ordner werden ältere Nachrichten beim Blättern nachgeladen.

## Suche

Das Suchfeld durchsucht zunächst den geöffneten Ordner. Über der Trefferliste lässt sich der Bereich auf das ganze Postfach
oder alle Postfächer erweitern. Papierkorb und Spam bleiben dabei außen vor. Gibt es keine Treffer, kannst du sie zusätzlich
durchsuchen.

Mehrere Wörter müssen alle vorkommen, die Reihenfolge ist egal. `"offene Rechnung"` in Anführungszeichen sucht die genaue
Wortfolge. Die Suchfilter (Regler-Symbol im Suchfeld) gibt es auch als Text:

| Filter | Bedeutung |
| --- | --- |
| `von:anna` | Absender |
| `an:bernd` | Empfänger (An oder Cc) |
| `betreff:"Angebot 42"` | Betreff |
| `hat:anhang` | nur mit Anhang |
| `seit:2026-01-31`, `bis:31.12.2026` | Zeitraum, beide Tage eingeschlossen |

Die englischen Namen `from:`, `to:`, `subject:`, `has:attachment`, `since:` und `until:` funktionieren ebenfalls.

- **IMAP** durchsucht Ordner für Ordner. Bei vielen großen Ordnern dauert das, besonders mit `hat:anhang`.
- **JMAP und ActiveSync** nutzen den Suchindex des Mailservers. Er entscheidet, ob auch Wortteile gefunden werden.
- Ordnerübergreifend lassen sich höchstens 1000 Treffer durchblättern.

## Als App installieren

- **Desktop (Chrome/Edge):** Installieren-Symbol in der Adressleiste oder *Einstellungen → App installieren → Jetzt installieren*
- **Android:** Browser-Menü → *App installieren*
- **iOS/iPadOS (ab 16.4):** Teilen → *Zum Home-Bildschirm*. Push funktioniert dort nur in der installierten App.

Danach unter *Einstellungen → Benachrichtigungen* Push auf dem jeweiligen Gerät aktivieren.

### E-Mail-Links (`mailto:`) mit Postwerk öffnen

Die Installation allein macht Postwerk nicht zum Standard-Mailprogramm. Das musst du im Betriebssystem einmal selbst einstellen:

- **Windows:** *Einstellungen → Apps → Standard-Apps*, nach `mailto` suchen und Postwerk wählen
- **macOS:** in Apple Mail *Mail → Einstellungen → Allgemein → Standard-E-Mail-Programm*
- **Linux:** Standard-Anwendungen der Desktop-Umgebung, oder im Terminal
  `xdg-mime default NAME.desktop x-scheme-handler/mailto` (die Datei der App liegt in `~/.local/share/applications`)
- **Android/iOS:** für installierte Web-Apps nicht möglich

Steht Postwerk nicht zur Auswahl, die App deinstallieren und neu installieren. Ohne Installation lässt sich Postwerk unter
*Einstellungen → App installieren* auch nur im Browser für E-Mail-Links anmelden (Chrome, Edge, Firefox am Desktop, nur über HTTPS).

## Entwicklung

Voraussetzung: Node.js ≥ 24.

```bash
npm install
npm run dev            # Server auf :8080 (tsx watch) + Vite auf :5173 (mit Proxy)
npm run typecheck
npm test               # Unit-Tests
npm run build          # Produktions-Build (apps/web/dist + apps/server/dist)
```

### Datenbank & Migrationen

Der Server greift über [Prisma](https://www.prisma.io/) auf SQLite zu (`better-sqlite3`). Das Schema
steht in `apps/server/prisma/schema.prisma`, die Migrationen in `apps/server/prisma/migrations/`.

```bash
# 1. schema.prisma ändern, dann Migration erzeugen (legt sie an und wendet sie auf ./data/postwerk.db an)
npm run db:migrate --workspace=@postwerk/server -- --name kurze_beschreibung

npm run db:status --workspace=@postwerk/server    # Stand der Datenbank
npm run db:studio --workspace=@postwerk/server    # Daten im Browser ansehen
```

Beim Serverstart wendet `src/db/migrate.ts` ausstehende Migrationen selbst an. Das Produktions-Image
braucht dafür keine Prisma-CLI. Die Buchführung (`_prisma_migrations`) ist dieselbe wie bei
`prisma migrate`. Jede Migration läuft in einer Transaktion; schlägt sie fehl, bleibt die Datenbank
unverändert und der Server startet nicht.

**Bitte beachten:** Prisma kennt weder `CHECK`-Constraints noch `COLLATE NOCASE`. Beides steht nur im
SQL von `0_init` (`users.username` und `groups.name` ohne Beachtung der Groß-/Kleinschreibung,
erlaubte Werte für `accounts.protocol` und `account_shares.permission`). Baut eine erzeugte Migration
eine dieser Tabellen neu auf (`-- RedefineTables`), muss das SQL von Hand ergänzt werden.
Ein Test (`test/migrate.test.ts`) prüft, dass Schema und Migrationen zusammenpassen.

### Integrationstests mit echten Mailservern

```bash
docker compose -f docker-compose.dev.yml up -d

# IMAP/SMTP gegen GreenMail
IT_IMAP=1 npm test --workspace=@postwerk/server

# JMAP gegen Stalwart (temporäres Admin-Passwort aus dem Log)
IT_JMAP=1 IT_JMAP_PASS='<passwort>' npm test --workspace=@postwerk/server

# ActiveSync gegen einen eigenen Server (legt einen Testordner an und räumt auf)
IT_EAS=1 IT_EAS_URL=https://mail.example.com IT_EAS_USER=user@example.com IT_EAS_PASS='…' \
  npm test --workspace=@postwerk/server
```

ActiveSync wird bei `npm test` außerdem immer gegen einen eingebauten Mock-Server getestet (`apps/server/test/eas-mock.ts`).

Nextcloud (Freigabelinks, CalDAV, CardDAV) wird bei `npm test` gegen einen Mock getestet
(`apps/server/test/nextcloud-mock.ts`). Für manuelle Tests gibt es eine echte Nextcloud als optionalen Dienst:

```bash
docker compose -f docker-compose.dev.yml --profile nextcloud up -d   # http://127.0.0.1:18082, admin / admin
```

Zusammen mit GreenMail lassen sich so auch Einladungen durchspielen: zwei GreenMail-Postfächer anlegen, mit dem einen
einen Termin mit dem anderen als Teilnehmer speichern und die Einladung im zweiten Postfach annehmen.

### Screenshots aktualisieren

Die Bilder in `docs/screenshots/` erzeugt ein Playwright-Skript. Es startet einen eigenen Server mit
leerem Datenverzeichnis und spielt Demo-Mails in GreenMail ein:

```bash
docker compose -f docker-compose.dev.yml up -d greenmail
npx playwright install chromium   # einmalig
npm run build
npm run screenshots
```

### Compose-Assistent (GitHub Page)

Die Seite liegt in `site/`: reines HTML, CSS und JavaScript ohne Build-Schritt.

```bash
python3 -m http.server -d site 8000   # lokal ansehen: http://localhost:8000
npm run check:site                    # Playwright-Durchlauf, validiert die erzeugten Dateien mit docker/podman compose
```

`.github/workflows/pages.yml` veröffentlicht sie bei Änderungen in `site/`. Dafür muss einmalig unter
*Settings → Pages → Source* **„GitHub Actions“** ausgewählt werden.
Kommen neue Umgebungsvariablen hinzu, müssen sie in `site/app.js` (`envVars()`) ergänzt werden.

### Continuous Integration

`.github/workflows/docker.yml` läuft bei jedem Push und Pull Request auf `main`/`master`, nicht aber bei Änderungen nur an `site/` oder an der Doku:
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
  src/mail/eas/     ActiveSync: WBXML, Client (Provisioning), Provider, Sync-Cache
  src/db/           Datenbankzugriff (Prisma Client) und Migrations-Runner
  prisma/           Datenbankschema und Migrationen
  src/routes/       REST-Endpunkte, WebSocket
  src/services/     Benutzer, Gruppen, Postfächer & Freigaben, Einstellungen, Uploads
  src/push/         Web Push
apps/web          React-Frontend (Vite, TanStack Query, Zustand, TipTap), Service Worker
site/             Compose-Assistent (GitHub Page)
scripts/          Screenshot-Skript und Prüfung der GitHub Page (Playwright)
docs/screenshots/ Bilder für diese README
.github/workflows CI: Tests + Docker-Image nach ghcr.io, GitHub Page
```

Neue Protokolle lassen sich über die Schnittstelle `MailProvider` (`apps/server/src/mail/provider.ts`) ergänzen.

## Lizenz

Noch festzulegen.
