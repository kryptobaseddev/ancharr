#!/usr/bin/env bash
set -euo pipefail
image="${1:?Supply a local image tag}"
cid=$(docker run --detach --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:noexec,nosuid,size=64m \
  --tmpfs /data:uid=1000,gid=1000,mode=0700,size=64m \
  --tmpfs /kb:uid=1000,gid=1000,mode=0700,size=64m \
  --health-interval 2s "$image")
trap 'docker rm -fv "$cid" >/dev/null' EXIT
test "$(docker exec "$cid" id -u)" -ne 0
for _ in {1..30}; do
  state=$(docker inspect --format '{{.State.Health.Status}}' "$cid")
  if [[ "$state" == healthy ]]; then break; fi
  sleep 2
done
test "$state" = healthy
docker exec "$cid" node -e "fetch('http://127.0.0.1:3077/api/kb').then(r => process.exit(r.status === 401 ? 0 : 1))"
docker exec -i "$cid" node --input-type=module < scripts/check-styles.mjs
