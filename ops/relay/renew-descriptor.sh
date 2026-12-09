#!/usr/bin/env bash
# Operator-side (local/offline) descriptor renewal script.
# Keeps operator-root.key strictly off the public relay VPSs. Safe to run from a
# weekly launchd/cron job: only mints and pushes a new revision when less than
# RENEW_BEFORE_DAYS remain (or when --force is passed).
set -euo pipefail

FORCE=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    *)
      echo "Usage: $0 [--force]" >&2
      exit 2
      ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
OPERATOR_DIR="${CAFE_RELAY_OPERATOR_DIR:-$HOME/.config/cafecode-relay-operator}"
RECIPE_FILE="${CAFE_RELAY_RECIPE_FILE:-$OPERATOR_DIR/operator-recipe.json}"
RELAY_CLI="${CAFE_RELAY_CLI:-$REPO_ROOT/apps/relay/dist/main.mjs}"
SSH_KEY="${CAFE_RELAY_SSH_KEY:-$HOME/.ssh/id_ed25519}"
SSH_KNOWN_HOSTS="${CAFE_RELAY_SSH_KNOWN_HOSTS:-$HOME/.ssh/known_hosts}"
RENEW_BEFORE_DAYS="${CAFE_RELAY_RENEW_BEFORE_DAYS:-30}"

SSH_OPTS=(
  -o BatchMode=yes
  -o ConnectTimeout=10
  -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$SSH_KNOWN_HOSTS"
  -i "$SSH_KEY"
)

NODES=(
  "0:UK:51.89.139.217:https://relay-uk.cafecode.sh/v1/network"
  "1:CA:149.56.128.191:https://relay-ca.cafecode.sh/v1/network"
  "2:USW:51.81.223.213:https://relay-us-west.cafecode.sh/v1/network"
)

test -d "$OPERATOR_DIR" || { echo "Operator directory missing: $OPERATOR_DIR" >&2; exit 1; }
test -f "$RECIPE_FILE" || { echo "Recipe file missing: $RECIPE_FILE" >&2; exit 1; }
test -f "$RELAY_CLI" || { echo "Built relay CLI missing: $RELAY_CLI (run yarn workspace @cafecode/relay-server build)" >&2; exit 1; }

if [ "$FORCE" -eq 0 ] && [ -f "$OPERATOR_DIR/network.json" ]; then
  REMAINING_DAYS=$(node -e '
    const fs = require("node:fs");
    const n = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    process.stdout.write(String(Math.floor((n.expiresAt - Date.now()) / 86_400_000)));
  ' "$OPERATOR_DIR/network.json")
  if [ "$REMAINING_DAYS" -ge "$RENEW_BEFORE_DAYS" ]; then
    echo "Descriptor still valid for ${REMAINING_DAYS} days (>= ${RENEW_BEFORE_DAYS}); nothing to do."
    exit 0
  fi
fi

node "$RELAY_CLI" configure --directory "$OPERATOR_DIR" --spec "$RECIPE_FILE"

NEW_REV=$(node -e '
  const fs = require("node:fs");
  const n = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(String(n.revision));
' "$OPERATOR_DIR/network.json")
NEW_EXPIRY=$(node -e '
  const fs = require("node:fs");
  const n = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.stdout.write(new Date(n.expiresAt).toISOString());
' "$OPERATOR_DIR/network.json")

echo "Signed revision $NEW_REV (expires $NEW_EXPIRY); distributing to 3 VPSs..."

for entry in "${NODES[@]}"; do
  IFS=: read -r idx label ip url_scheme url_rest <<< "$entry"
  url="${url_scheme}:${url_rest}"
  cfg="$OPERATOR_DIR/node-${idx}.json"
  sha=$(shasum -a 256 "$cfg" | awk '{print $1}')
  echo "=== Pushing node-${idx}.json to $label ($ip) ==="
  scp "${SSH_OPTS[@]}" "$cfg" "ubuntu@$ip:/tmp/node.json.next"
  ssh "${SSH_OPTS[@]}" "ubuntu@$ip" "set -euo pipefail
    got=\$(sha256sum /tmp/node.json.next | awk '{print \$1}')
    test \"\$got\" = \"$sha\"
    sudo install -o root -g cafecode-relay-test -m 0640 /tmp/node.json.next /etc/cafecode-relay-test/node.json.next
    rm -f /tmp/node.json.next
    sudo -u cafecode-relay-test /opt/cafecode-relay-node/node /opt/cafecode-relay-test/current/main.mjs --config /etc/cafecode-relay-test/node.json.next --check
    sudo mv -f /etc/cafecode-relay-test/node.json.next /etc/cafecode-relay-test/node.json
    sudo systemctl reload cafecode-relay-test.service
    sleep 1
    sudo journalctl -u cafecode-relay-test.service -n 3 --no-pager
  "
  live_rev=$(curl -sS --max-time 8 "$url" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(String(d.revision));')
  test "$live_rev" = "$NEW_REV" || { echo "Mismatch on $label: expected revision $NEW_REV, got $live_rev" >&2; exit 1; }
  echo "$label verified live at revision $live_rev"
done

echo "All 3 relay nodes updated to revision $NEW_REV (expires $NEW_EXPIRY)."
