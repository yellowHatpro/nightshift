#!/usr/bin/env bash
# Builds and checkpoints the isolated `nightshift-worker` Fly.io Sprite (zero connector grants).
set -euo pipefail
cd "$(dirname "$0")/.."

SPRITE="${SPRITE_BIN:-sprite}"
WORKER="${WORKER_SPRITE:-nightshift-worker}"
ENVF=".env.worker"

if [ ! -f "$ENVF" ]; then
  {
    echo "NIGHTSHIFT_WORKER_KEY=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  } > "$ENVF"
fi
# shellcheck disable=SC1090
. "./$ENVF"

echo "1/6 Building dependency-free worker bundle"
npm run build -w @nightshift/worker

echo "2/6 Pushing worker dist to $WORKER"
tmp=$(mktemp -d)
mkdir -p "$tmp/nightshift-worker"
cp -r apps/worker/dist apps/worker/package.json "$tmp/nightshift-worker/"
cat > "$tmp/nightshift-worker/worker.env" <<EOF
PORT=8080
WORKER_PORT=8080
NIGHTSHIFT_WORKER_KEY=$NIGHTSHIFT_WORKER_KEY
WORKER_ROOT=/home/sprite/nightshift-work
WORKER_CHECKPOINTS_DIR=/home/sprite/nightshift-checkpoints
EOF

tar -C "$tmp" -cf - nightshift-worker | "$SPRITE" exec -s "$WORKER" --stdin -- bash -c '
  rm -rf ~/nightshift-worker && tar -xf - -C ~ && chmod 600 ~/nightshift-worker/worker.env
'
rm -rf "$tmp"

echo "3/6 Registering sprite-env worker service on :8080"
"$SPRITE" exec -s "$WORKER" --no-stdin -- bash -c '
  sprite-env services delete nightshift-worker >/dev/null 2>&1 || true
  sprite-env services create nightshift-worker \
    --cmd /bin/bash \
    --args "-lc,set -a; . ~/nightshift-worker/worker.env; set +a; exec node ~/nightshift-worker/dist/index.js" \
    --dir /home/sprite/nightshift-worker \
    --http-port 8080
'

echo "4/6 Applying strict egress deny-all network policy"
"$SPRITE" api -s "$WORKER" /policy/network -- -s -X POST -H "Content-Type: application/json" \
  -d '{"rules":[{"domain":"*","action":"deny"}]}' >/dev/null
"$SPRITE" config update -s "$WORKER" --url-auth public >/dev/null
URL=$("$SPRITE" info -s "$WORKER" | awk '/^URL/{print $2}')
sleep 2

echo "5/6 Verifying worker health"
for _ in $(seq 1 20); do
  if curl -fs -H "X-Nightshift-Key: $NIGHTSHIFT_WORKER_KEY" "$URL/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl -fs -H "X-Nightshift-Key: $NIGHTSHIFT_WORKER_KEY" "$URL/health"; echo

echo "6/6 Creating clean baseline checkpoint"
out=$("$SPRITE" exec -s "$WORKER" --no-stdin -- sprite-env checkpoints create --comment "nightshift-worker baseline")
CP=$(echo "$out" | grep -o 'v[0-9]*' | head -1)
grep -v '^NIGHTSHIFT_WORKER_URL=\|^NIGHTSHIFT_WORKER_BASELINE=' "$ENVF" > "$ENVF.tmp" || true
{
  cat "$ENVF.tmp"
  echo "NIGHTSHIFT_WORKER_URL=$URL"
  echo "NIGHTSHIFT_WORKER_BASELINE=$CP"
} > "$ENVF"
rm -f "$ENVF.tmp"

echo "Done. Worker URL: $URL (baseline checkpoint: $CP)"
