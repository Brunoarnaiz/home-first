#!/usr/bin/env bash
# Deploy to your home server from a git ref, never from your working tree:
#
#   DEPLOY_HOST=me@my-box bash deploy/deploy.sh [ref]       # default origin/main
#
# Takes APP_DIR (default: the repo root) at that ref with `git archive`, copies
# it over ssh and, there, with sudo:
#   1. creates the system user <SERVICE> if missing;
#   2. installs the version in /opt/<SERVICE>/<commit> with `npm ci`;
#   3. runs `npm test` AS THE SERVICE USER, with the server's Node: if it
#      fails, nothing changes;
#   4. points /opt/<SERVICE>/current at it, installs the unit and restarts
#      (running turns get 45 s to finish);
#   5. polls the health endpoint and, if it doesn't come up in 20 s, rolls
#      back to the previous version.
# Keeps the last three versions. First-time setup (secrets, tunnel): README.
set -euo pipefail

REF="${1:-origin/main}"
HOST="${DEPLOY_HOST:?set DEPLOY_HOST, e.g. me@my-box}"
SERVICE="${SERVICE:-home-first}"
PORT="${PORT:-8787}"
HEALTH="${HEALTH_PATH:-/health}"
UNIT_FILE="${UNIT_FILE:-deploy/home-first.service}"   # relative to APP_DIR
ROOT=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
APP_DIR="${APP_DIR:-.}"

case "$REF" in origin/*) git -C "$ROOT" fetch --quiet origin "${REF#origin/}" ;; esac
COMMIT=$(git -C "$ROOT" rev-parse --short=12 "$REF^{commit}")
TAR=$(mktemp --suffix=.tar)
trap 'rm -f "$TAR"' EXIT
git -C "$ROOT" archive --format=tar --prefix="$COMMIT/" "$COMMIT:${APP_DIR#./}" > "$TAR"

echo "$SERVICE @ $REF ($COMMIT) → $HOST"
scp -q "$TAR" "$HOST:/tmp/$SERVICE-$COMMIT.tar"
ssh "$HOST" sudo bash -s -- "$COMMIT" "$SERVICE" "$PORT" "$HEALTH" "$UNIT_FILE" <<'REMOTE'
set -euo pipefail
COMMIT="$1" SERVICE="$2" PORT="$3" HEALTH="$4" UNIT_FILE="$5"
TAR="/tmp/$SERVICE-$COMMIT.tar"
BASE="/opt/$SERVICE"
CONF="/etc/$SERVICE"
UNIT="/etc/systemd/system/$SERVICE.service"
trap 'rm -f "$TAR"' EXIT

id -u "$SERVICE" >/dev/null 2>&1 ||
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SERVICE"
install -d -m 755 -o root -g root "$BASE"
install -d -m 700 -o root -g root "$CONF"
if [ ! -s "$CONF/$SERVICE.env" ]; then
  echo "Missing $CONF/$SERVICE.env: copy deploy/env.example and fill it in (root, 0600)." >&2
  exit 2
fi
chown root:root "$CONF/$SERVICE.env"
chmod 600 "$CONF/$SERVICE.env"

NEW="$BASE/.$COMMIT"
rm -rf "$NEW"
mkdir -p "$NEW"
tar -xf "$TAR" -C "$NEW" --strip-components=1
cd "$NEW"
# Dev dependencies too: the tests run here. Code is owned by root, read-only for the service.
npm ci --ignore-scripts --no-audit --no-fund --no-update-notifier --loglevel=error
chown -R root:root "$NEW"
chmod -R u=rwX,go=rX "$NEW"

LOG="/tmp/$SERVICE-tests.log"
if ! runuser -u "$SERVICE" -- env HOME=/tmp npm test --silent > "$LOG" 2>&1; then
  grep -E '^not ok|^# (pass|fail)' "$LOG" >&2 || tail -30 "$LOG" >&2
  echo "Tests fail on the server ($LOG): nothing changed." >&2
  rm -rf "$NEW"
  exit 3
fi
grep -E '^# (pass|fail)' "$LOG" | tr '\n' ' '; echo "(on $(hostname), as $SERVICE)"

rm -rf "${BASE:?}/$COMMIT"
mv "$NEW" "$BASE/$COMMIT"
BEFORE=$(readlink "$BASE/current" || true)
switch_to() {
  ln -sfn "$1" "$BASE/.current"
  mv -T "$BASE/.current" "$BASE/current"     # atomic
  install -m 644 -o root -g root "$BASE/current/$UNIT_FILE" "$UNIT"
  systemctl daemon-reload
  systemctl enable --quiet "$SERVICE.service"
  systemctl restart "$SERVICE.service"
}
healthy() {
  for _ in $(seq 1 20); do
    curl -fsS --max-time 2 "http://127.0.0.1:$PORT$HEALTH" >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
switch_to "$BASE/$COMMIT"
if ! healthy; then
  journalctl -u "$SERVICE.service" -n 30 --no-pager >&2 || true
  if [ -n "$BEFORE" ] && [ "$BEFORE" != "$BASE/$COMMIT" ]; then
    echo "It does not start: rolling back to $BEFORE" >&2
    switch_to "$BEFORE"
  fi
  exit 4
fi

# The current one and two more to roll back to.
find "$BASE" -mindepth 1 -maxdepth 1 -type d ! -name '.*' -printf '%T@ %p\n' | sort -rn | tail -n +4 | cut -d' ' -f2- |
  xargs -r rm -rf
echo "$SERVICE $COMMIT running: $(curl -fsS "http://127.0.0.1:$PORT$HEALTH")"
REMOTE
