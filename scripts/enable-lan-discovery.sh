#!/usr/bin/env bash
# Run on a Linux Docker host with a stable LAN address and a working HTTPS proxy.
set -euo pipefail
proxy=${1:?Usage: enable-lan-discovery.sh NPM_CONTAINER ANCHARR_CONTAINER}
hub=${2:?Missing Ancharr container}
[[ $proxy =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ && $hub =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]*$ ]]
unit=/etc/systemd/system/ancharr-local.service
[[ $EUID == 0 && ! -e $unit && ! -L $unit ]] || {
    echo "Run as root on a host without an existing ancharr-local.service." >&2
    exit 1
}
systemctl is-active --quiet avahi-daemon
publisher=$(command -v avahi-publish)
[[ $publisher =~ ^/[a-zA-Z0-9_./-]+$ ]]
command -v avahi-resolve-host-name >/dev/null
if avahi-resolve-host-name -4 ancharr.local >/dev/null 2>&1; then
    echo "Another device already advertises ancharr.local." >&2
    exit 1
fi

origin=$(docker exec "$hub" node -e 'console.log(new URL(process.env.BETTER_AUTH_URL).origin)')
[[ $origin =~ ^https://[a-z0-9][a-z0-9.-]+\.[a-z0-9-]+$ && $origin != https://ancharr.local ]]
host=${origin#https://}
addr=$(getent ahostsv4 "$host" | awk 'NR==1 {print $1}')
[[ $addr =~ ^(10\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])|192\.168)\.[0-9]+\.[0-9]+$ ]]
ip -4 -o addr show scope global | awk -v addr="$addr/24" '$4==addr {found=1} END {exit !found}' || {
    echo "The HTTPS hostname must resolve to a local private /24 interface." >&2
    exit 1
}
curl --noproxy '*' -fsS --max-time 10 --resolve "$host:443:$addr" "$origin/api/health" |
    grep -Fq '"app":"ancharr"'

# Never append to an existing custom configuration.
prefix=$(printf %s "${addr%.*}" | sed 's/\./[.]/g')
conf=/data/nginx/custom/http.conf
docker exec "$proxy" sh -ec '
    test ! -e "$1" && test ! -L "$1" || { echo "Preserving existing NPM http.conf" >&2; exit 1; }
    grep -Fq "include /data/nginx/custom/http[.]conf;" /etc/nginx/nginx.conf
    if grep -Fq "ancharr.local" /data/nginx/proxy_host/*.conf; then exit 1; fi
    nginx -t
' sh "$conf"
docker exec -i "$proxy" sh -ec 'umask 077; set -C; cat > "$1"' sh "$conf" <<NGINX
# Ancharr discovery
server {
    listen 80;
    server_name ancharr.local;
    access_log off;
    if (\$realip_remote_addr !~ "^${prefix}[.][0-9]+\$") { return 403; }
    if (\$request_method !~ ^(GET|HEAD)\$) { return 405; }
    add_header Cache-Control "no-store" always;
    add_header Referrer-Policy "no-referrer" always;
    return 302 $origin/;
}
NGINX
rollback() {
    docker exec "$proxy" sh -ec '
        grep -qx "# Ancharr discovery" "$1" && rm -f "$1"
        nginx -t && nginx -s reload
    ' sh "$conf"
}
trap rollback EXIT
docker exec "$proxy" sh -ec 'nginx -t && nginx -s reload'
for _ in {1..10}; do
    target=$(curl --noproxy '*' -sS --max-time 3 --resolve "ancharr.local:80:$addr" \
        -o /dev/null -w '%{http_code} %{redirect_url}' http://ancharr.local/ || true)
    if [[ $target == "302 $origin/" ]]; then break; fi
    sleep 1
done
[[ $target == "302 $origin/" ]] || { echo "Discovery redirect failed verification" >&2; exit 1; }

set -C
cat > "$unit" <<UNIT
[Unit]
Description=Ancharr local discovery
After=avahi-daemon.service network-online.target
Wants=avahi-daemon.service network-online.target

[Service]
ExecStart=$publisher -R -a ancharr.local $addr
DynamicUser=yes
NoNewPrivileges=yes
Restart=on-failure
RestartSec=15

[Install]
WantedBy=multi-user.target
UNIT
if ! systemctl daemon-reload || ! systemctl enable --now ancharr-local.service ||
    ! avahi-resolve-host-name -4 ancharr.local | awk -v addr="$addr" '$2==addr {found=1} END {exit !found}'; then
    systemctl disable --now ancharr-local.service || true
    rm -f "$unit"
    systemctl daemon-reload
    exit 1
fi
trap - EXIT
printf 'Open http://ancharr.local/ to reach %s/\n' "$origin"
