#!/usr/bin/env bash
# Run on the Docker host. The private proxy key stays in NPM, only its hash reaches Ancharr.
set +x
set -euo pipefail
proxy=${1:?Usage: enable-lan-setup.sh NPM_CONTAINER ANCHARR_CONTAINER TRUSTED_SUBNET/24}
hub=${2:?Missing Ancharr container}
subnet=${3:?Missing trusted subnet}
[[ $proxy =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ && $hub =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]
[[ $subnet =~ ^(10\.[0-9]{1,3}|172\.(1[6-9]|2[0-9]|3[01])|192\.168)\.[0-9]{1,3}\.0/24$ ]] || {
    echo "Specify one directly connected private IPv4 /24 network." >&2
    exit 1
}
IFS=. read -r _ octet2 octet3 _ <<< "$subnet"
[[ $octet2 == "$((10#$octet2))" && $octet3 == "$((10#$octet3))" && $octet2 -lt 256 && $octet3 -lt 256 ]]
gateway=$(ip -4 route show default | awk '/^default via / && !found {print $3; found=1}')
[[ $gateway =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
host=$(docker exec "$hub" node -e '
    const u = new URL(process.env.BETTER_AUTH_URL);
    if (u.protocol !== "https:" || u.port || u.pathname !== "/" || u.username || u.password) process.exit(1);
    console.log(u.hostname);
')
[[ $host =~ ^[a-z0-9][a-z0-9.-]+\.[a-z0-9-]+$ ]]
docker exec "$hub" sh -ec 'test -s /data/.setup-code && test ! -e /data/.lan-setup.sha256'
docker exec "$proxy" sh -ec '
    cd /data/nginx/custom
    grep -Fq "include /data/nginx/custom/http_top[.]conf;" /etc/nginx/nginx.conf
    test ! -e http_top.conf || { echo "Preserving existing NPM http_top.conf" >&2; exit 1; }
    grep -Fq "server_name $1;" /data/nginx/proxy_host/*.conf
    nginx -t
' sh "$host"

# Use the original TCP peer, even when NPM trusts a forwarded address.
docker exec -i "$proxy" sh -se -- "$host" "$subnet" "$gateway" <<'NPM' | docker exec -i "$hub" node -e '
    const fs = require("node:fs");
    const hash = fs.readFileSync(0,"utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(hash)) process.exit(1);
    fs.writeFileSync("/data/.lan-setup.sha256", hash, {flag:"wx",mode:0o600});
'
set +x
set -C
umask 077
cd /data/nginx/custom
proof=$(openssl rand -hex 32)
test "${#proof}" = 64
name=$(printf %s "$1" | sed 's/\./[.]/g')
cat > http_top.conf <<CONF
# Ancharr local enrollment
geo \$realip_remote_addr \$ancharr_lan_peer {
    default 0;
    $2 1;
    $3 0;
}
map "\${server_name}|\${host}|\${scheme}|\${uri}|\${ancharr_lan_peer}" \$ancharr_enrollment {
    default "";
    "~^${name}[|]${name}[|]https[|]/api/setup[|]1\$" "$proof";
}
more_set_input_headers "X-Ancharr-Enrollment: \$ancharr_enrollment";
CONF
if ! nginx -t >/dev/null 2>&1 || ! nginx -s reload >/dev/null 2>&1; then
    rm -f http_top.conf
    echo "NPM did not accept the LAN setup configuration" >&2
    exit 1
fi
printf %s "$proof" | sha256sum | cut -d" " -f1
NPM
printf 'Open https://%s/ from the trusted network. First enrollment retires the local proof.\n' "$host"
