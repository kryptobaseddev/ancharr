#!/usr/bin/env bash
set -euo pipefail
image="${1:?Supply a local image tag}"
cid=$(docker run --detach --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --tmpfs /tmp:noexec,nosuid,size=64m \
  --tmpfs /data:uid=1000,gid=1000,mode=0700,size=64m \
  --tmpfs /kb:uid=1000,gid=1000,mode=0700,size=64m \
  -e BETTER_AUTH_URL=https://ancharr.example.test --health-interval 2s "$image")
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
docker exec -i "$cid" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { get } from "node:http";
const html = await (await fetch("http://127.0.0.1:3077/")).text();
const asset = html.match(/\/assets\/[^"']+\.js/)?.[0];
assert.ok(asset, "no hashed script asset on /");
for (const encoding of ["br", "gzip"]) {
  const res = await new Promise((resolve, reject) =>
    get(`http://127.0.0.1:3077${asset}`, { headers: { "Accept-Encoding": encoding } }, resolve).on("error", reject),
  );
  res.resume();
  assert.equal(res.headers["content-encoding"], encoding);
}
console.log("Verified hashed assets are served precompressed");
JS
docker exec -i "$cid" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { request } from "node:http";
const post = request("http://127.0.0.1:3077/api/setup", {
  method: "POST",
  headers: {
    Host: "ancharr.example.test",
    Origin: "https://ancharr.example.test",
    "X-Forwarded-Proto": "https",
    "Content-Type": "application/json",
  },
}, async (res) => {
  let body = "";
  for await (const chunk of res) body += chunk;
  assert.equal(res.statusCode, 403);
  assert.match(JSON.parse(body).error, /ANCHARR_TRUSTED_PROXIES/);
  console.log("Verified HTTPS owner setup requires trusted local enrollment");
});
post.end(JSON.stringify({name:"Test", email:"sample@example.test", password:"synthetic-passphrase"}));
JS
