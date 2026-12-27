# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Postwerk is a self-hosted web mailer for the homelab: a Fastify API plus a React SPA, with IMAP/SMTP, JMAP and Exchange ActiveSync, optional Nextcloud integration (share links, CalDAV calendar, CardDAV contacts), shipped as a single Docker image.

## Commands

Node ≥ 24, npm workspaces (`packages/shared`, `apps/server` = `@postwerk/server`, `apps/web` = `@postwerk/web`). The shell may print harmless `fnm` PATH warnings.

```bash
npm run dev              # server :8080 (tsx watch) + Vite :5173 (proxies /api and /api/ws to :8080)
npm run typecheck        # all workspaces (web also checks the service worker via tsconfig.sw.json)
npm test                 # server tests (vitest); web has no tests
npm run build            # web (icons, tsc, vite) then server (esbuild via build.mjs)
npm run check:site       # Playwright check of the GitHub Page in site/

# single test file / single test
npm test -w apps/server -- test/pim.test.ts
npm test -w apps/server -- test/pim.test.ts -t "ganztägige"
# API tests inside one describe share state (setup user, connected Nextcloud) built up by earlier
# tests – filter by the describe name, e.g. -t "über die HTTP-API", not by a single later test

# Prisma (schema: apps/server/prisma/schema.prisma)
npm run db:migrate -w apps/server -- --name kurze_beschreibung
```

`test`, `typecheck`, `dev` and `build` in the server all run `prisma generate` first (client goes to `apps/server/src/generated/prisma`). Vitest uses a temp `DATA_DIR` and a fixed `APP_SECRET` (`apps/server/vitest.config.ts`).

Integration tests against real servers are skipped unless enabled: `IT_IMAP=1` (GreenMail), `IT_JMAP=1 IT_JMAP_PASS=…` (Stalwart), `IT_EAS=1 IT_EAS_URL=… IT_EAS_USER=… IT_EAS_PASS=…`. Test servers: `docker compose -f docker-compose.dev.yml up -d` (Nextcloud only with `--profile nextcloud`). ActiveSync and Nextcloud always run against in-repo mocks (`test/eas-mock.ts`, `test/nextcloud-mock.ts`).

## Architecture

**Shared contract.** `packages/shared/src/index.ts` holds all DTO types and zod schemas used by both sides. It is consumed as TypeScript source (no build step). Add new API shapes here first; the server validates request bodies with these schemas.

**Server composition.** `buildApp(db)` in `apps/server/src/app.ts` creates the `AppContext` (`context.ts`: services, `MailManager`, `RealtimeHub`, `PushService`), wires the Nextcloud/PIM services and registers the route modules in `src/routes/`. Tests build the app the same way and drive it with `app.inject` (session cookie + `x-csrf-token` for non-GET).

**Mail providers.** Every protocol implements `MailProvider` (`src/mail/provider.ts`); `createProvider` in `src/mail/manager.ts` picks IMAP/SMTP, JMAP or EAS. `MailManager` caches providers per account (closes idle ones), checks access (`ctx.manager.get(userId, accountId, need)` with `read`/`full` access for shared team mailboxes), and runs watchers (IDLE / EventSource / Ping) whose events go to the WebSocket hub and Web Push. All providers send via `buildRaw` in `src/mail/mime.ts` (MailComposer), so outgoing features such as iMIP `icalEvent` work for every protocol at once.

**Database.** Prisma 7 with the better-sqlite3 adapter on `./data/postwerk.db`. On startup `src/db/migrate.ts` applies pending migrations itself (no Prisma CLI in the image) using Prisma's `_prisma_migrations` bookkeeping. Prisma doesn't know `CHECK` constraints or `COLLATE NOCASE`; they exist only in the `0_init` SQL. If a generated migration redefines one of those tables (`-- RedefineTables`), add them back by hand. `test/migrate.test.ts` checks that schema and migrations match. Account passwords are encrypted with `SecretBox` (AES-256-GCM, key from `APP_SECRET` or `data/secret.key`).

**Nextcloud / PIM** (`src/services/nextcloud/`). One app password per user (Login Flow v2) is used for WebDAV share links and CalDAV/CardDAV. `NextcloudClient.request` (node:http, honours `allowSelfSigned`) is the transport; `dav.ts` adds PROPFIND/REPORT/PUT/DELETE/MOVE, multistatus parsing and ETag handling (412 → 409). Frontend IDs for calendars, events, address books and contacts are base64url-encoded DAV hrefs, checked against the user's collection path on decode. `ical.ts` / `vcard.ts` (ical.js) edit existing objects in place so unknown properties survive. Recurring events are expanded server-side, and edits use `scope: 'this' | 'all'`. Attendees get `SCHEDULE-AGENT=CLIENT`; Postwerk sends iMIP invitations, replies and cancellations itself through the user's mail account (`invitations.ts`). Per-user PIM settings live in `users.pim_settings` (falling back to the old `NextcloudSettings.pim`) and are merged with `DEFAULT_PIM_SETTINGS`. Routes: `routes/nextcloud.ts`, `routes/pim.ts`.

**Additional CalDAV/CardDAV accounts** (`src/services/dav/`). Besides the Nextcloud (always connected automatically after Login Flow), users can add any number of `DavAccount`s (password in `SecretBox`). `discovery.ts` finds the home sets (entered URL → `/.well-known/caldav|carddav` → `current-user-principal` → home-set; a direct collection URL is used as is). `PimSources.sources(userId)` returns all sources (`key` = `'nc'` or account id, separate `DavClient`s for CalDAV/CardDAV since they may live on different hosts); `CalendarService`/`ContactsService` iterate them with `Promise.allSettled`, so one unreachable server doesn't block the others. Calendar/address book IDs: Nextcloud keeps plain base64url(href); account collections are `d.<accountId>.<base64url(href)>` (`encodeSourceId`/`decodeSourceId` in `dav.ts`). Moving an event to a calendar of another source is PUT + DELETE instead of MOVE. The UI gates calendar/contact features on `GET /api/pim` (`calendars`/`contacts`), not on the Nextcloud status.

**Frontend** (`apps/web/src`).
- **Routes and layout:** Three sections with their own routes: `/mail/...`, `/calendar/:view?/:date?` and `/contacts/:book?/:contactId?`. They are switched from `TitleBar`. Each page reuses the `.workspace` / `.nav-panel` / `.right-area` / `.list-panel` / `.reader-panel` layout, so the mobile `data-view` CSS and `.bottom-nav` work the same way everywhere.
- **Server state:** All API access goes through the TanStack Query hooks in `api/hooks.ts` (query keys in `keys`). `api/client.ts` adds the CSRF header.
- **UI state:** Kept in zustand (`store/ui.ts`): compose state, settings dialog, toasts.
- **Styling:** All CSS is in `theme/app.css` and uses the tokens from `theme/tokens.css`. There is no CSS framework and no component library; shared primitives are in `components/primitives.tsx`.

## Conventions

- **Language:** UI text, code comments, README and commit messages are in German, and UI text addresses the user with "du". Commit subjects follow `Bereich: Beschreibung`, e.g. `Kalender: …`.
- **Commits:** Create a commit after every completed feature, fix or other change, once typecheck and tests pass. Keep unrelated changes in separate commits. Push only when asked.
- **Translations:** Every UI string goes through i18next. Add each key to both `i18n/de.ts` and `i18n/en.ts`.
- **Dependencies:** New server dependencies are pinned to exact versions, like Prisma and ical.js.
- **Environment variables:** New ones must also be added to `site/app.js` (`envVars()`), the compose wizard on the GitHub Page, and to the table in the README.
- **CI:** `.github/workflows/docker.yml` runs typecheck and tests, then builds the multi-arch image to ghcr.io on pushes and PRs to `main`/`master`.
