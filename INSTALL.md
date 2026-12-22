# Docker installation

This guide installs Ancharr from a release checkout onto the local Docker host. It builds the image locally; no published registry image is required.

## Before you start

- Use a local Docker context with Docker Compose v2. Run every command from the release checkout root.
- Choose a host loopback port. The default is `3077`; confirm that another service does not own it.
- Check volume ownership before first startup. The defaults are `ancharr_data` and `ancharr_kb`. If either exists, identify its owner before continuing. For a separate installation, set unique `ANCHARR_DATA_VOLUME` and `ANCHARR_KB_VOLUME` values. Never share one installation's volumes with another writer.
- Multiple installations need distinct Compose project names, local `ANCHARR_IMAGE` tags, `BACKUP_ROOT` directories, volume names, `ANCHARR_PORT` values and `SMOKE_PORT` values.
- To override the port, set `ANCHARR_PORT` in the shell or Compose environment. For local setup, also set `BETTER_AUTH_URL=http://localhost:<same-port>`. The default origin is `http://localhost:3077`.

## Build and start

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

1. On the Docker host, open `http://localhost:3077` (or the selected port). Use `localhost`, not an IP address, and connect directly rather than through a proxy.
2. Follow the **Create your owner account** flow. When prompted, only the owner should run `docker compose exec ancharr cat /data/.setup-code` in a private terminal on the Docker host. Enter the one-time code directly in the browser.
3. Keep the setup code out of agents, chat, tickets and shared logs. Successful enrollment deletes the code and closes owner setup.

## Enable remote HTTPS access

Complete local owner setup first. Then:

1. Choose one final HTTPS hostname and set `BETTER_AUTH_URL` to that exact origin, including an HTTPS port if non-default and no trailing path.
2. Run `docker compose up -d` to apply the origin change.
3. Configure a trusted reverse proxy to terminate HTTPS and forward only to the Ancharr loopback port. Send `Strict-Transport-Security: max-age=31536000` at the proxy after verifying HTTPS. Do not expose the Docker port on a LAN or public interface.
4. Sign in at the final HTTPS origin, then enroll passkeys and an authenticator there. Passkeys are bound to that hostname.

## Persistent data

Compose mounts `ancharr_data` at `/data` and `ancharr_kb` at `/kb`. These volumes hold the SQLite database, knowledge base, generated authentication secret and optional Web Push keys. Keep them and their backups private. If `ANCHARR_MASTER_KEY` is configured, back it up separately from `/data`. Never use a volume-deleting Compose command as an upgrade or cleanup step.

## Upgrade and roll back

The host needs Docker, `curl` and Node.js. `ANCHARR_IMAGE` must be a writable local image tag; the default is `ancharr:local`. The script creates candidate and rollback tags beside that image without publishing them.

The upgrade script does not read the Compose `.env` file. Before a first upgrade, set the current `ANCHARR_IMAGE`, `ANCHARR_PORT` and `BETTER_AUTH_URL` in the shell when they differ from the defaults. Afterward, the script loads and updates `./data/backups/ancharr/active-volumes.env`, which records the active image, volume names, port and origin. Explicit shell values take precedence, so keep them current.

Preview the local staged upgrade, then run it:

```sh
./scripts/upgrade-local.sh --dry-run
./scripts/upgrade-local.sh
```

The script checks for a local Docker context, verifies the selected port and auth origin, builds and smoke-tests a candidate, stops the single writer for cutover, and stores private backups under `./data/backups/ancharr/<timestamp>`. It retains the original volumes and attempts automatic restoration if cutover fails.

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

An agent needs an explicit owner request before running installation, upgrade, rollback or other Docker-mutating commands. Agents must not read, capture or print setup codes, credentials, environment files, databases, knowledge-base content, backups or generated secrets, and must not send them to another agent or service. Do not publish images or assume a registry namespace is available.
