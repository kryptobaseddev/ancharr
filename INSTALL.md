# Docker installation

Install the published Linux AMD64 or ARM64 image from GitHub Container Registry (GHCR) or build from source. Both paths use the same Compose service and persistent storage.

## Before you start

- Use a local Docker context with Docker Compose v2. Run every command from the release checkout root.
- Choose a host loopback port. The default is `3077`; confirm that another service does not own it.
- Check volume ownership before first startup. The defaults are `ancharr_data` and `ancharr_kb`. If either exists, identify its owner before continuing. For a separate installation, set unique `ANCHARR_DATA_VOLUME` and `ANCHARR_KB_VOLUME` values. Never share one installation's volumes with another writer.
- Multiple installations need distinct Compose project names, local `ANCHARR_IMAGE` tags, `BACKUP_ROOT` directories, volume names, `ANCHARR_PORT` values and `SMOKE_PORT` values.
- To override the port, set `ANCHARR_PORT` in the shell or Compose environment. For local setup, also set `BETTER_AUTH_URL=http://localhost:<same-port>`. The default origin is `http://localhost:3077`.

## Install from GHCR

On the Docker host, download the [release source](https://github.com/kryptobaseddev/ancharr/releases/tag/v0.2.2) and extract it, or run the following in a new directory's parent. Keep the checkout for Compose and recovery.

```sh
git clone --branch v0.2.2 --depth 1 https://github.com/kryptobaseddev/ancharr.git
cd ancharr
```

From the release root, create a private Compose file of settings and start the prebuilt image. The first command refuses to overwrite an existing `.env`. For a custom installation, set the image and any port, origin or volume overrides in that file before startup. Unset conflicting shell overrides first.

```sh
(umask 077 && set -C && printf '%s\n' 'ANCHARR_IMAGE=ghcr.io/kryptobaseddev/ancharr:v0.2.2' > .env) &&
  docker compose up -d --no-build --pull always
```

For an immutable install, use the release's `ghcr.io/kryptobaseddev/ancharr@sha256:…` manifest digest in `.env` instead of the tag. Keep credentials out of Git. Continue with [service verification](#verify-the-service).

## Build from source instead

Use a separate checkout with no registry image override. A build can replace a local tag.

```sh
docker compose up -d --build
```

This is the complete clean-install command. Compose builds `ancharr:local`, creates the named volumes if needed, and publishes the container only on `127.0.0.1`.

## Verify the service

```sh
curl -fsS http://127.0.0.1:3077/api/health
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3077/api/kb
```

Replace `3077` with the selected `ANCHARR_PORT`. The health response must contain `"status":"ok"`. The unauthenticated knowledge-base request must print `401`; any other response stops the setup until its cause is understood.

## Create the first owner

1. Open the [private HTTPS address](#enable-remote-https-access) on the same network, or open `http://localhost:3077` directly on the Docker host.
2. Choose a username and an email address. The email address is your sign-in ID. Enter your password twice. It can be a long phrase of 12–128 characters.
3. Review the local network and connect any services you use. Choose **Skip for now** to go straight to the dashboard.

With LAN enrollment configured, you do not need to copy a secret. Any client on the allowed network can claim an unowned hub. Use this only on a trusted network. Other installations require proof of access to the Docker host. In a private container terminal the owner can run `cat /data/.setup-code` or from the host use `docker compose exec ancharr cat /data/.setup-code`. Keep the code out of chat and logs. Successful owner creation closes enrollment immediately and deletes the code.

### Allow first claim from a trusted LAN

For a Linux Docker host with Nginx Proxy Manager, first set up the [HTTPS address](#enable-remote-https-access) on port 443. On a trusted, directly connected private IPv4 /24, run the helper once on the host with your NPM container, Ancharr container and LAN subnet.

```sh
sudo bash scripts/enable-lan-setup.sh npm "$(docker compose ps -q ancharr)" 192.168.1.0/24
```

This requires NPM with the headers-more module and an unused `/data/nginx/custom/http_top.conf`. NPM checks the original peer and excludes the host's default gateway. Use the code instead if other proxies, shared NAT or untrusted devices appear as LAN clients. The first eligible person to finish account creation owns the hub. There is no timer. Set the wizard file below to false to pause enrollment.

NPM keeps a private key in that file. Only its hash goes to Ancharr. Protect NPM backups. The hub removes the hash after enrollment. To revoke LAN approval earlier, remove only `/data/.lan-setup.sha256` from the Ancharr volume. You may also remove the helper-created NPM file if unchanged, validate with `nginx -t` and reload NPM.

### Find Ancharr at ancharr.local

If the proxy runs on the same Linux host, you can add a local shortcut. The host needs systemd, Avahi with its utilities, curl, and a stable private IPv4 address on a /24. The HTTPS hostname must resolve to that address. NPM must serve port 80 with a free `/data/nginx/custom/http.conf`.

```sh
sudo bash scripts/enable-lan-discovery.sh npm "$(docker compose ps -q ancharr)"
```

Open `http://ancharr.local/` on the same network. The helper checks that the shortcut redirects to your existing HTTPS address before advertising it. Enter credentials only on that HTTPS site. If your network filters multicast or the name is already taken, use the HTTPS address directly. Discovery does not grant enrollment rights, issue certificates or modify public DNS.

To remove the shortcut, disable and stop `ancharr-local.service`, remove the helper's unit from `/etc/systemd/system` and run `systemctl daemon-reload`. Remove only the unchanged helper-created `http.conf` inside NPM. Check `nginx -t` before reloading NPM. Repeat setup if the host address changes.

### Resume or repeat setup

The default for a new installation is `ANCHARR_FIRST_RUN=true`. It is read only when creating `/data/wizard.json`. Existing hubs with an owner start with the wizard off. An interrupted wizard survives container restarts. Finishing or skipping writes `{"enabled":false}` to that private file.

An admin can choose **Connections → Run network setup again**. Alternatively save `{"enabled":true}` in `/data/wizard.json` and refresh the browser. Set it to false to turn the wizard off. An existing owner must sign in before network setup. This setting never deletes an account, resets a password or enables a second owner.

## Enable remote HTTPS access

On a headless NAS you can use your permanent HTTPS address from the first visit. No SSH tunnel or initial localhost sign-in is needed.

1. Point a private DNS name at your reverse proxy. Set `BETTER_AUTH_URL=https://ancharr.home.example` in the Compose `.env` file, replacing the example with that exact hostname and any nonstandard HTTPS port.
2. If already running, apply the change with `docker compose up -d --no-build --pull never`.
3. Restrict access to your LAN or private network. At the HTTPS listener, preserve the original `Host` including its port and overwrite `X-Forwarded-Proto` with `https`. Forward to the loopback port or to `ancharr:3077` over a private Docker network shared with your proxy. Keep the app port off LAN and WAN interfaces.
4. Verify HTTPS, then send `Strict-Transport-Security: max-age=31536000` from the proxy. Use the same HTTPS address for [owner setup](#create-the-first-owner), sign-in and passkeys.

## Connect other services

In **Overview**, open **Local network**. Review and save your private DNS zone and, if available, the proxy’s private IPv4 address. This step records the network profile without contacting any provider. You can add the proxy address later.

Pair supported read-only connections (DNS, reverse proxy, Docker, media, `*arr`, downloads, storage export, Home Assistant, or Tailscale) under **Connections** (on phone, **More → Connections**). Add a device or service from **Infrastructure → Devices** or **Services**, choose **Set up private route**, and review the DNS and HTTPS changes before approving. Existing conflicting records are preserved. See [private route requirements](README.md#create-a-private-route). Tailscale is optional and does not configure DNS or publish the hub.

Manage accounts and scoped MCP agent keys under **Avatar menu → Admin settings**, and configure optional local Ollama or BYOK cloud chat under **Hub AI** (built-in routines and quick actions run locally without an AI key). See [command line and supported systems](README.md#supported-systems-agent-tools-and-boundaries) for MCP CLI usage and boundaries.

## Persistent data

Compose mounts `ancharr_data` at `/data` and `ancharr_kb` at `/kb`. These volumes hold the SQLite database, knowledge base, generated authentication secret and optional Web Push keys. Keep them and their backups private. If `ANCHARR_MASTER_KEY` is configured, back it up separately from `/data`. Never use a volume-deleting Compose command as an upgrade or cleanup step.

## Upgrade and roll back

The host needs Bash, Docker Compose v2, `curl` and Node.js. Keep the existing service running until the upgrade script stops it. The script uses a writable local image tag and creates candidate and rollback tags without publishing them.

The upgrade script does not read the Compose `.env` file. Before a first upgrade, set the current `ANCHARR_IMAGE`, `ANCHARR_PORT` and `BETTER_AUTH_URL` in the shell when they differ from the defaults. Afterward, the script loads and updates `./data/backups/ancharr/active-volumes.env`, which records the active image, volume names, port and origin. Explicit shell values take precedence, so keep them current.

### Upgrade a GHCR installation

Use the same Compose project and directory. Check that `docker compose ps` shows the existing running instance. Select the new release's published manifest digest. Use a unique local deployment tag for this installation, including on rollback. Set the current port and origin in the shell if customized.

```sh
IMAGE=ghcr.io/kryptobaseddev/ancharr@sha256:REPLACE_WITH_RELEASE_DIGEST
docker pull "$IMAGE" &&
  docker tag "$IMAGE" ancharr:deployed &&
  ANCHARR_IMAGE=ancharr:deployed SKIP_BUILD=1 ./scripts/upgrade-local.sh
```

The script pins the running container's previous image ID and volumes before switching. Afterward use the [active-state commands](#keep-compose-on-the-active-image-and-volumes) below. Never run a plain Compose update using the original `.env` alone after switching volumes.

### Upgrade a source build

Preview the local staged upgrade, then run it:

```sh
./scripts/upgrade-local.sh --dry-run
./scripts/upgrade-local.sh
```

### Recovery for both paths

The script checks for a local Docker context, verifies the selected port and auth origin, smoke-tests the candidate, stops the single writer for cutover, and stores private backups under `./data/backups/ancharr/<timestamp>`. It retains the original volumes and attempts automatic restoration if cutover fails.

Rollback restores the original volumes to their cutover state. It does not merge later writes from candidate volumes. Export or back up any post-cutover changes you need before a manual rollback.

To restore a specific backup, replace the marked value with its directory name. The existence check must pass before the quoted rollback invocation runs:

```sh
BACKUP_DIR="./data/backups/ancharr/REPLACE_WITH_TIMESTAMP"
test -f "$BACKUP_DIR/rollback.env" &&
  ./scripts/upgrade-local.sh rollback "$BACKUP_DIR"
```

### Keep Compose on the active image and volumes

After every successful upgrade or rollback, use `active-volumes.env` for subsequent Compose commands. A plain `docker compose up` can otherwise select stale defaults or shell overrides. This sequence preserves the active state without changing the shell or printing any settings:

```sh
env -u ANCHARR_IMAGE -u ANCHARR_DATA_VOLUME -u ANCHARR_KB_VOLUME \
  -u ANCHARR_PORT -u BETTER_AUTH_URL \
  docker compose \
  --env-file ./data/backups/ancharr/active-volumes.env \
  up -d --no-build --pull never
```

If the installation already has a private Compose `.env`, add `--env-file .env` immediately before the active-state option. Compose then retains those private settings while the later active-state file selects the current image, volumes, port and origin. Do not display either file.

Keep backup metadata and archives private. Do not run two installations or upgrade commands against the same volumes.

## Automation boundary

An agent needs an explicit owner request before running installation, upgrade, rollback or other Docker-mutating commands. Agents must not read, capture or print setup codes, credentials, environment files, databases, knowledge-base content, backups or generated secrets, and must not send them to another agent or service. Installing from GHCR requires no image publication.
