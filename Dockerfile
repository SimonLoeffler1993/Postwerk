# syntax=docker/dockerfile:1
# Postwerk – selbst gehosteter Web-Mailer (IMAP/SMTP + JMAP)

ARG NODE_VERSION=24

########################  Build  ########################
# Läuft auf der Plattform des Build-Rechners: Das Ergebnis (JS/HTML) ist
# plattformunabhängig, so bleibt der Multi-Arch-Build (arm64) schnell.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN npm ci --no-audit --no-fund

COPY . .
ARG POSTWERK_VERSION=0.1.0
ENV POSTWERK_VERSION=${POSTWERK_VERSION}
RUN npm run build

########################  Produktions-Abhängigkeiten  ########################
# Läuft auf der Zielplattform: better-sqlite3 ist ein natives Modul. Normalerweise wird ein
# vorgebautes Binary geladen; die Build-Werkzeuge sind nur der Fallback (Stage wird verworfen).
FROM node:${NODE_VERSION}-alpine AS deps
RUN apk add --no-cache python3 make g++
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
# --omit=optional: sonst kommt die Prisma-CLI (samt mysql2, effect, TypeScript) als optionaler Peer
# von @prisma/client mit. Der Server braucht sie nicht, Migrationen wendet er selbst an.
RUN npm ci --omit=dev --omit=optional --workspace=@postwerk/server --no-audit --no-fund

########################  Runtime  ########################
FROM node:${NODE_VERSION}-alpine AS runtime
LABEL org.opencontainers.image.title="Postwerk" \
      org.opencontainers.image.description="Selbst gehosteter Web-Mailer mit IMAP/SMTP und JMAP"

# Sicherheitsupdates für Pakete des Basisimages. npm, corepack und yarn werden zur Laufzeit nicht
# gebraucht und bringen eigene, oft verwundbare Abhängigkeiten mit.
RUN apk upgrade --no-cache \
  && apk add --no-cache su-exec tzdata tini \
  && rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data \
    WEB_DIR=/app/web

COPY --from=deps /app/node_modules ./node_modules
# enthält auch server/migrations (Prisma-Migrationen, werden beim Start angewendet)
COPY --from=build /app/apps/server/dist ./server
COPY --from=build /app/apps/web/dist ./web
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh && mkdir -p /data && chown node:node /data

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/entrypoint.sh"]
CMD ["node", "server/index.js"]
