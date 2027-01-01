#!/usr/bin/env bash
# Builds and deploys `nightshift-ctrl` (Control Plane + Web UI + Capabilities) to the trusted Fly.io Sprite.
set -euo pipefail
cd "$(dirname "$0")/.."

SPRITE="${SPRITE_BIN:-sprite}"
CTRL="${CTRL_SPRITE:-nightshift-ctrl}"

[ -f .env.worker ] || { echo "Run scripts/build-worker-baseline.sh first"; exit 1; }
if [ ! -f .env.ctrl ]; then
  cat > .env.ctrl <<EOF
PORT=8080
NIGHTSHIFT_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
NIGHTSHIFT_WEBHOOK_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
# Set to true to let everyone read the board. Changes always need the password.
NIGHTSHIFT_PUBLIC_VIEW=false
NIGHTSHIFT_DATA_DIR=/home/sprite/nightshift-data
# Set your Fly Sprites Connectors Gateway URLs below:
# AI_GATEWAY_URL=http://sprite.internal/v1/gateway/<provider>/<connection-id>
# AI_MODEL=<model name>
# GITHUB_GATEWAY_URL=http://sprite.internal/v1/gateway/github/<connection-id>
# SEARCH_GATEWAY_URL=http://sprite.internal/v1/gateway/custom/<connection-id>
EOF
  chmod 600 .env.ctrl
  echo "Created .env.ctrl — add your Sprites Connector gateway URLs and re-run if needed."
fi

echo "1/3 Building core, ctrl, and web UI"
npm run build

echo "2/3 Packaging and pushing to $CTRL"
tmp=$(mktemp -d)
mkdir -p "$tmp/nightshift"
cp package.json package-lock.json "$tmp/nightshift/"
mkdir -p "$tmp/nightshift/packages/core" "$tmp/nightshift/apps/ctrl" "$tmp/nightshift/apps/web"
cp packages/core/package.json "$tmp/nightshift/packages/core/"
cp -r packages/core/dist "$tmp/nightshift/packages/core/"
cp apps/ctrl/package.json "$tmp/nightshift/apps/ctrl/"
cp -r apps/ctrl/dist "$tmp/nightshift/apps/ctrl/"
cp -r apps/web/dist "$tmp/nightshift/apps/web/"
cp -r capabilities "$tmp/nightshift/"
cat .env.worker .env.ctrl > "$tmp/nightshift/nightshift.env"

# macOS tar adds "._" metadata files by default, and the app cannot read them.
COPYFILE_DISABLE=1 tar --no-xattrs -C "$tmp" -cf - nightshift | "$SPRITE" exec -s "$CTRL" --stdin -- bash -c '
  mkdir -p ~/nightshift ~/nightshift-data
  rm -rf ~/nightshift/apps ~/nightshift/packages ~/nightshift/capabilities
  tar -xf - -C ~
  chmod 600 ~/nightshift/nightshift.env
  cd ~/nightshift && npm install --omit=dev --workspace=@nightshift/core --workspace=@nightshift/ctrl
'
rm -rf "$tmp"

echo "3/3 Starting/restarting sprite-env service on :8080"
"$SPRITE" exec -s "$CTRL" --no-stdin -- bash -c '
  if sprite-env services restart nightshift-ctrl >/dev/null 2>&1; then
    echo "Service restarted"
  else
    sprite-env services create nightshift-ctrl \
      --cmd /bin/bash \
      --args "-lc,cd ~/nightshift && exec node apps/ctrl/dist/index.js" \
      --dir /home/sprite/nightshift \
      --http-port 8080
  fi
  for _ in $(seq 1 20); do
    curl -fsS -m 3 http://127.0.0.1:8080/api/health >/dev/null 2>&1 && { echo "Health check passed"; exit 0; }
    sleep 1
  done
  echo "The app did not start. Read /.sprite/logs/services/nightshift-ctrl.log on the Sprite." >&2
  exit 1
'

URL=$("$SPRITE" info -s "$CTRL" | awk '/^URL/{print $2}')
echo "Deployed Nightshift Control Plane: $URL"
echo "The board asks for the NIGHTSHIFT_PASSWORD value in .env.ctrl."
echo
echo "By default, only your Fly.io organization can open this URL. The runner and the GitHub webhook need a public URL."
echo "Then everyone can reach the sign-in, and only the password protects the board. To accept this, run:"
echo "  $SPRITE config update -s $CTRL --url-auth public"
