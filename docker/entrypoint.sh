#!/bin/sh
# Startet Postwerk als unprivilegierter Benutzer.
# PUID/PGID erlauben es, die Rechte an das Host-Verzeichnis (./data) anzupassen.
set -e

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

if [ "$(id -u)" = "0" ]; then
  # Benutzer "node" an gewünschte IDs anpassen
  if [ "$(id -g node)" != "$PGID" ]; then
    sed -i "s/^node:x:[0-9]*:/node:x:${PGID}:/" /etc/group
    sed -i "s/^\(node:x:[0-9]*\):[0-9]*:/\1:${PGID}:/" /etc/passwd
  fi
  if [ "$(id -u node)" != "$PUID" ]; then
    sed -i "s/^node:x:[0-9]*:/node:x:${PUID}:/" /etc/passwd
  fi
  mkdir -p "${DATA_DIR:-/data}"
  chown -R node:node "${DATA_DIR:-/data}"
  exec su-exec node "$@"
fi

exec "$@"
