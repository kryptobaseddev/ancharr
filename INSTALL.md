# Docker installation

Install the published Linux AMD64 or ARM64 image from GitHub Container Registry (GHCR) or build from source. Both paths use the same Compose service and persistent storage.

## Before you start

- Use a local Docker context with Docker Compose v2. Run every command from the release checkout root.
- Choose a host loopback port. The default is `3077`; confirm that another service does not own it. Keep `ANCHARR_BIND_ADDRESS=127.0.0.1` for local-only setup; set it to the exact private LAN IP only if another LAN device must create the first owner.
- Check volume ownership before first startup. The defaults are `ancharr_data` and `ancharr_kb`. If either exists, identify its owner before continuing. For a separate installation, set unique `ANCHARR_DATA_VOLUME` and `ANCHARR_KB_VOLUME` values. Never share one installation's volumes with another writer.
- Multiple installations need distinct Compose project names, local `ANCHARR_IMAGE` tags, `BACKUP_ROOT` directories, volume names, `ANCHARR_PORT` values and `SMOKE_PORT` values.
- To override the port or bind address, set `ANCHARR_PORT` or `ANCHARR_BIND_ADDRESS` in the shell or Compose environment. For local setup, also set `BETTER_AUTH_URL=http://localhost:<same-port>`. The default origin is `http://localhost:3077`.

## Install from GHCR

On the Docker host, download the [release source](https://github.com/kryptobaseddev/ancharr/releases/tag/v0.38.0) and extract it, or run the following in a new directory's parent. Keep the checkout for Compose and recovery.

```sh
git clone --branch v0.38.0 --depth 1 https://github.com/kryptobaseddev/ancharr.git
cd ancharr
```

From the release root, create a private Compose file of settings and start the prebuilt image. The first command refuses to overwrite an existing `.env`. For a custom installation, set the image and any port, origin or volume overrides in that file before startup. Unset conflicting shell overrides first.

```sh
(umask 077 && set -C && printf '%s\n' 'ANCHARR_IMAGE=ghcr.io/kryptobaseddev/ancharr:v0.38.0' > .env) &&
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

1. Open `http://localhost:3077` on the Docker host or the [private HTTPS address](#enable-remote-https-access). For direct setup from another LAN device, set `ANCHARR_BIND_ADDRESS` in `.env` to the host's exact private LAN IP and recreate the container; do not use `0.0.0.0`.
2. Choose a username and an email address. The email address is your sign-in ID. Enter your password twice. It can be a long phrase of 12–128 characters.
3. Ancharr opens the [setup of your network](README.md#set-up-your-network). Select **Start setup**, or **Skip for now** to go straight to the dashboard.

The first owner can be created from localhost on the Docker host, directly from the private LAN, or through an explicitly trusted HTTPS proxy. By default, Compose publishes only on loopback; the Docker gateway is accepted only for that loopback binding so the host browser can reach the app. With a private LAN bind, Ancharr requires the exact configured address in the browser and rejects the Docker gateway and peers on the container bridge. The first successful account becomes the hub admin. Enrollment closes in SQLite and stays closed after restarts; resetting the data volume creates a new hub that needs an owner again. There is no timer or setup code. Run only one Ancharr process on a data volume: the one-owner guarantee covers simultaneous requests to that process, not a second process starting during the claim. Keep the hub port off the public internet. A plain tunnel or headerless reverse proxy is indistinguishable from the local browser; never expose a fresh hub through one before it is claimed.

For enrollment through an HTTPS proxy, set `ANCHARR_TRUSTED_PROXIES` in `.env` to the exact proxy container address on a private shared Docker network. Do not trust the hub's Docker gateway. Keep the proxy restricted to your LAN. Ancharr accepts enrollment only when every address in the `X-Forwarded-For` chain is valid, private, and not Docker's: the hub's own gateway, other containers on its networks and loopback addresses are refused, and so are untrusted proxies. See [trusted proxy setup](#enable-remote-https-access) for finding the proxy container address.

**Create the owner before you open the hub to the outside.** Ancharr only sees the address it is given, so an outside visitor can look like a home device when something on the way hides their address: a tunnel (for example Cloudflare Tunnel or Tailscale Funnel) in front of a proxy that replaces `X-Forwarded-For`, a proxy whose published port is on a Docker network that Ancharr is not on, or a router port forward to Docker Desktop. Until the owner exists, use no tunnel and no port forward to the proxy or the hub. Ancharr refuses the first owner through Cloudflare and Tailscale Funnel, when they pass on web requests. It also refuses Docker Desktop's default network `192.168.65.0/24`, except for the standard address `http://localhost`, which only that computer can open. It cannot recognize every other tunnel, or a Docker Desktop network you changed.

On Docker Desktop, create the owner before you configure HTTPS: leave `BETTER_AUTH_URL` out and open `http://localhost` with the port you chose, not a LAN address. If your home network itself is `192.168.65.0/24`, create the owner on the Docker host the same way.

With `network_mode: host`, macvlan or ipvlan, Ancharr cannot tell your devices from other containers or outside visitors, so it cannot protect owner setup there. Create the owner first with the standard Compose network and without HTTPS, on the Docker host or at the address in `ANCHARR_BIND_ADDRESS`. Then change the network and set `BETTER_AUTH_URL`. Your data stays in the volume.

If the HTTPS proxy runs on the Docker host itself, not in a container, its requests arrive from the Docker gateway, which cannot create the owner. Create the owner first without `BETTER_AUTH_URL`, at `http://localhost` or, on a server without a browser, at the address in `ANCHARR_BIND_ADDRESS`. Then set the HTTPS address.

### Allow first claim from a trusted LAN

For a Linux Docker host with Nginx Proxy Manager, first set up the [HTTPS address](#enable-remote-https-access) on port 443. On a trusted, directly connected private IPv4 /24, run the helper once on the host with your NPM container, Ancharr container and LAN subnet.

```sh
sudo bash scripts/enable-lan-setup.sh npm "$(docker compose ps -q ancharr)" 192.168.1.0/24
```

This optional method requires NPM with the headers-more module and an unused `/data/nginx/custom/http_top.conf`. NPM checks the original peer and excludes the host's default gateway. Do not use this helper with other proxies, shared NAT or untrusted devices that appear as LAN clients. The first eligible person to finish account creation owns the hub. There is no timer. Set the wizard file below to false to pause enrollment.

NPM keeps a private key in that file. Only its hash goes to Ancharr. Protect NPM backups. The hub removes the hash after enrollment. To revoke LAN approval earlier, remove only `/data/.lan-setup.sha256` from the Ancharr volume. You may also remove the helper-created NPM file if unchanged, validate with `nginx -t` and reload NPM.

### Find Ancharr at ancharr.local

If the proxy runs on the same Linux host, you can add a local shortcut. The host needs systemd, Avahi with its utilities, curl, and a stable private IPv4 address on a /24. The HTTPS hostname must resolve to that address. NPM must serve port 80 with a free `/data/nginx/custom/http.conf`.

```sh
sudo bash scripts/enable-lan-discovery.sh npm "$(docker compose ps -q ancharr)"
```

Open `http://ancharr.local/` on the same network. The helper checks that the shortcut redirects to your existing HTTPS address before advertising it. Enter credentials only on that HTTPS site. If your network filters multicast or the name is already taken, use the HTTPS address directly. Discovery does not grant enrollment rights, issue certificates or modify public DNS.

To remove the shortcut, disable and stop `ancharr-local.service`, remove the helper's unit from `/etc/systemd/system` and run `systemctl daemon-reload`. Remove only the unchanged helper-created `http.conf` inside NPM. Check `nginx -t` before reloading NPM. If the host address changes, remove the shortcut this way first and then run the helper again; it refuses to replace an existing one.

### Resume or repeat setup

The default for a new installation is `ANCHARR_FIRST_RUN=true`. It is read only when creating `/data/wizard.json`. Existing hubs with an owner start with the wizard off. An interrupted wizard survives container restarts. Finishing or skipping sets `"enabled"` to `false` in that private file.

An admin can open setup again under **Connections → Open setup and its report**, and change the saved DNS zone and proxy address with **Connections → Run network setup again**. Alternatively set `"enabled"` to `true` in `/data/wizard.json`, keep the rest of the file, and refresh the browser. Set it to false to turn the wizard off. An existing owner must sign in before network setup. This setting never deletes an account, resets a password or enables a second owner.

## Enable remote HTTPS access

On a headless NAS you can use your permanent HTTPS address from the first visit. No SSH tunnel or initial localhost sign-in is needed.

1. Point a private DNS name at your reverse proxy. Set `BETTER_AUTH_URL=https://ancharr.home.example` in the Compose `.env` file, replacing the example with that exact hostname and any nonstandard HTTPS port. Before the first owner exists, also set `ANCHARR_TRUSTED_PROXIES` to the proxy's exact address on a private Docker network shared with Ancharr. This lets a headless NAS accept a first-owner claim from the LAN without a setup code.
2. If already running, apply the change with `docker compose up -d --no-build --pull never`.
3. Restrict access to your LAN or private network. At the HTTPS listener, preserve the original `Host` including its port and overwrite `X-Forwarded-Proto` with `https`. Forward to `ancharr:3077` over a private Docker network shared with your proxy, or to the loopback port. With the loopback port, [create the owner](#create-the-first-owner) before you set the HTTPS address. Keep the app port off public interfaces. The default bind is loopback; direct LAN setup requires setting `ANCHARR_BIND_ADDRESS` to a specific private IP. Let the proxy append the client to `X-Forwarded-For`, as NPM does.
4. Tell Ancharr which proxy is yours, so that wrong passwords count for each visitor alone. With the proxy and Ancharr on one Docker network of your own, for example the proxy at `172.22.0.2` and Ancharr at `172.22.0.3`, sign in through the proxy as an administrator. Ancharr names the proxy's container and asks whether it is yours. It works at once, without a file or a restart, and you can change it under **Admin settings**. Ancharr trusts only that container at that address, and asks again when either changes. It never offers a Docker gateway such as `172.22.0.1`, because everyone who uses a published port arrives from there; it then tells you to use one Docker network instead. Docker's default `bridge` network has no names, so create your own network. Ancharr can check a proxy only over IPv4.

   If Ancharr is on several Docker networks, the one it shares with the proxy must be its main one, the network of its default gateway: only there can Ancharr tell the gateway from the proxy. The simplest way is to connect Ancharr to that network alone. With Docker 28 or newer and a current Docker Compose you can instead give that network the highest `gw_priority` in Ancharr's Compose file, then run `docker compose up -d`:

   ```yaml
   services:
     ancharr:
       networks:
         npm_default:
           gw_priority: 1
         other_network:
   ```

   With `network_mode: host`, or with an address of its own on your home network (macvlan or ipvlan), Ancharr shares a network with your other devices, so do not count on the question there; use the setting for experts below. The same holds for a Docker network whose gateway you set by hand to something other than the bridge itself (`DefaultGatewayIPv4`).

   Say yes only if that container is the program where you set up Ancharr's web address. After a yes to anything else, such as a container that only passes connections on, someone could guess passwords through it without being slowed down.

   For experts, set `ANCHARR_TRUSTED_PROXIES` in `.env` to the one proxy address Ancharr sees, not a network range, and restart. Through the loopback port that is the Docker gateway, which Ancharr deliberately refuses for proxy-based enrollment. Over a shared Docker network it is the proxy container's own address: `docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' <proxy container>`. Use that shared network and keep it private. Ancharr verifies the entire forwarded client chain and refuses a chain containing a public, invalid or missing address.
5. Verify HTTPS, then send `Strict-Transport-Security: max-age=31536000` from the proxy. Use the same HTTPS address for [owner setup](#create-the-first-owner), sign-in and passkeys.

## Recognize devices by hardware address

Optional, on a Linux host or NAS. A container cannot see which hardware (MAC) address a device has. The host keeps a small table of the devices it talked to in the last minutes. To let Ancharr read it, remove the `#` in front of this line under `volumes` in `compose.yaml`, then run `docker compose up -d`. A plain restart does not add it.

```yaml
- /proc/1/net/arp:/run/ancharr/host-arp:ro
```

- It is one file, read-only, and needs no extra rights or network access. It shows the IP and hardware addresses of devices near the host, also those outside the ranges you approved. Ancharr keeps only those of devices that answered its own scan, and leaves out an address that several devices share, as behind a repeater.
- Hardware addresses from this table are shown to signed-in people and never go to an AI model.
- Without the line everything else works the same. If you replace `compose.yaml` in an upgrade, remove the `#` again.
- It does not help on Docker Desktop, where the table is that of a virtual machine, or if Ancharr has its own address on your network (macvlan), because its scan then does not pass through the host.

## Connect other services

In **Overview**, open **Local network**. Review and save your private DNS zone and, if available, the proxy’s private IPv4 address. This step records the network profile without contacting any provider. You can add the proxy address later.

Pair supported read-only connections (DNS, reverse proxy, Docker, media, `*arr`, downloads, storage export, Home Assistant, or Tailscale) under **Connections** (on phone, **More → Connections**). For Home Assistant, choose **Group devices by room** only if the token belongs to an administrator there; without it, devices are listed without rooms. **Save what devices are doing** is off by default. People, device trackers and presence are never saved. Add a device or service from **Infrastructure → Devices** or **Services**, choose **Set up private route**, and review the DNS and HTTPS changes before approving. Existing conflicting records are preserved. See [private route requirements](README.md#create-a-private-route). Tailscale is optional and does not configure DNS or publish the hub.

### Check dynamic DNS drift manually

In **Overview**, under **Local network → Dynamic DNS drift**, an administrator can enter a public hostname, an observation source URL and the name of the updater already in use. The source must allow a credential-free GET and return JSON with this exact shape:

```json
{"address":"1.1.1.1","observedAt":"2026-01-01T00:00:00Z"}
```

`observedAt` is the source's UTC observation time. An observation older than 15 minutes, or more than 5 minutes in the future, is stale. Otherwise Ancharr compares an observed IPv4 address with the A answers, or an IPv6 address with the AAAA answers, and reports match or drift with the source and both timestamps. Observed and DNS addresses must be public; private, special-use or split-horizon answers produce no drift conclusion. An unavailable source or DNS answer also produces no drift conclusion.

The check runs only when selected. URL credentials, query strings and fragments are rejected. Every observation-source DNS answer must be outside local, private, link-local and other blocked special-use ranges; direct Docker daemon ports 2375/2376 are also refused. Ancharr connects only to the validated address and refuses redirects. A device at home with a public IPv6 address counts as public, so name only a source you trust. The entries and result stay in browser memory; Ancharr does not save them to the KB or action journal, emit an event, schedule another check, or change DNS or the configured updater. Drift guidance names that updater so the owner can inspect it directly.

Manage accounts and scoped MCP agent keys under **Avatar menu → Admin settings**, and configure optional local Ollama or BYOK cloud chat under **Hub AI** (built-in routines and quick actions run locally without an AI key). See [command line and supported systems](README.md#supported-systems-agent-tools-and-boundaries) for MCP CLI usage and boundaries.

## Persistent data

Compose mounts `ancharr_data` at `/data` and `ancharr_kb` at `/kb`. These volumes hold the SQLite database, knowledge base, generated authentication secret and optional Web Push keys. Keep them and their backups private. If `ANCHARR_MASTER_KEY` is configured, back it up separately from `/data`. Never use a volume-deleting Compose command as an upgrade or cleanup step.

## Upgrade and roll back

The host needs Bash, Docker Compose v2, `curl` and Node.js. Keep the existing service running until the upgrade script stops it. The script uses a writable local image tag and creates candidate and rollback tags without publishing them.

The upgrade script reads `.env` for the bind address, image, port and origin on the first upgrade. Afterward, it loads and updates `./data/backups/ancharr/active-volumes.env`, which records the active image, volume names, bind address, port and origin. Explicit shell values take precedence, so keep them current.

### Before you upgrade to 0.4.0

Version 0.4.0 moves all your knowledge into one new knowledge base. This happens once, by itself, on the first start of 0.4.0, and it only goes one way: once your records are in the new knowledge base (AKB), the old tables are removed.

- **Update this checkout first.** Run the upgrade script that comes with 0.4.0. The one from 0.3 does not notice when your knowledge could not be imported, and cannot say why.
- **Your way back.** The upgrade script leaves your old volumes as they are and also saves a backup archive of them. Keep both. Its `rollback` command starts 0.3 again on the old volumes. Ancharr itself has no way back.
- **Restore both databases together.** From 0.4.0 on, `ancharr.db` and `akb-primary.db` belong together. Always restore them from the same backup. If only the knowledge base is older, Ancharr opens it and tells administrators from when on changes are missing. If the two went separate ways, Ancharr refuses the knowledge base and changes nothing.
- **Keep `pins.db` with them.** Home PINs, their waiting times and the list of scenes that ask for one are in `pins.db` in the same folder. The upgrade script checks and saves it. Without this file the PINs are gone and scenes no longer ask for one.
- **Free disk space.** The import first saves a copy of your current database in a new, dated folder under `knowledge-backups` in the data folder, checks that the copy holds every record, and only then imports. It needs free space of about three times the size of `ancharr.db` and its `-wal` file together, plus 8 MiB. The upgrade script also needs room for the backup archive and for a second set of volumes. Ancharr never replaces or removes the copy that the import made.
- **If the import cannot finish,** nothing is changed. The upgrade script notices it, says why and what to do, and starts your previous version again on the old volumes. For example, it names the file in `/kb` that could not be read. Correct such a file before anything else, because version 0.3 may not start with it either. If the script gives no reason, check free space and the files in `/kb` before you try again. If you upgraded without the script, 0.4.0 keeps running: Ancharr shows *Knowledge is not available* and **Try again**, and connections, routines and settings still work. Only administrators see the reason and can try again; members read that an administrator has to look at it. The reasons are: not enough free disk space; knowledge files that cannot be read; a database and knowledge base that come from different backups; a knowledge base file that this database has never used; a knowledge base made by another version that needs a conversion; another Ancharr opening the same data folder; or an import that could not be verified.
- **Notices after the import** appear to administrators on the Knowledge page until they dismiss them, and the most important one also shows as a line on the briefing. Dismissing one keeps its records and the backup. The cards about imported records and records left out name the backup folder, for example *The full backup is in your data folder under `knowledge-backups/…`*.
  - *The knowledge base is from an earlier backup*: only `akb-primary.db` was put back, so later changes are missing. The card gives both times. To get the changes back, stop Ancharr and restore both databases from the same backup, before you change anything else.
  - *Your knowledge from 0.3 was imported*: every record was imported and checked, and nothing was left out. Your knowledge is now in the new knowledge base (AKB), with history and undo. If some records had extra details with no place in the new knowledge base, the card says so; those details are only in the backup.
  - *N records could not be imported*: each line names one cause, for example that an address is not valid or that a device was not in the old database, with up to three of the records it kept out, the most first; the rest are counted. Names are shown as they were stored, but a name that looks like a password is hidden. If nothing at all could be imported, the card says *No records from this import were added.* **Download file** saves `ancharr-kept-records.json` with the records in full; add them again with the right details.
  - *N records were imported without a damaged detail*: everything else about them was imported. The downloaded file has the original text of what was left out. Here too, if nothing was added, the card says *No records from this import were added.*
  - *An older version of Ancharr changed N records*: an older version ran on this data after the import, so its changes were kept apart. **Review changes** shows them, and you decide whether to import them.
  - *An unused knowledge file was kept*: it did not match this database, so Ancharr moved it into the data folder's backups and did not use it.
  - *The data folder is on a network share*: stop Ancharr and move the data folder to a local disk. NFS and SMB do not keep the file locks the databases need reliably.
  - *The data folder is on a combined folder*: this works on most systems, but a direct path is safer. On Unraid, use a path on the cache or on one disk, such as `/mnt/cache/appdata`, instead of `/mnt/user`.

### Upgrade a GHCR installation

Use the same Compose project and directory. Update the checkout to the new release first; replace the marked value with its tag. Your private `.env` and `./data/backups` stay in place. If you downloaded the release source instead of cloning, extract the new one over the old files in the same directory.

```sh
git fetch --depth 1 origin tag REPLACE_WITH_RELEASE_TAG &&
  git checkout REPLACE_WITH_RELEASE_TAG
```

Check that `docker compose ps` shows the existing running instance. Select the new release's published manifest digest. Use a unique local deployment tag for this installation, including on rollback. Set the current port and origin in the shell if customized.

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

If the script was interrupted before it reported a result, do not run `docker compose up`, which may start the old volumes. Run `docker compose start`, then run the upgrade script again; it takes the volumes from the running container.

Rollback starts the previous version again on the volumes it used before that upgrade. It does not merge later writes from the newer volumes. Export or back up any changes you need before a manual rollback. Always go back with the script: an older version started by hand on the newer volumes does not know guest sessions, and treats a guest as a member.

To go back to the state before a specific upgrade, replace the marked value with its directory name. The existence check must pass before the quoted rollback invocation runs:

```sh
BACKUP_DIR="./data/backups/ancharr/REPLACE_WITH_TIMESTAMP"
test -f "$BACKUP_DIR/rollback.env" &&
  ./scripts/upgrade-local.sh rollback "$BACKUP_DIR"
```

Rollback needs the old volumes and the old image, so do not remove them while you may want to go back. It does not unpack the archives. `data.tar.gz` and `kb.tar.gz` in the backup directory are a second copy of both volumes for the case that a volume is lost; no command restores them for you.

### Keep Compose on the active image and volumes

After every successful upgrade or rollback, use `active-volumes.env` for subsequent Compose commands. A plain `docker compose up` can otherwise select stale defaults or shell overrides. This sequence preserves the active state without changing the shell or printing any settings:

```sh
env -u ANCHARR_IMAGE -u ANCHARR_DATA_VOLUME -u ANCHARR_KB_VOLUME \
  -u ANCHARR_BIND_ADDRESS -u ANCHARR_PORT -u BETTER_AUTH_URL \
  docker compose \
  --env-file ./data/backups/ancharr/active-volumes.env \
  up -d --no-build --pull never
```

If the installation already has a private Compose `.env`, add `--env-file .env` immediately before the active-state option. Compose then retains those private settings while the later active-state file selects the current image, volumes, port and origin. Do not display either file.

Keep backup metadata and archives private. Do not run two installations or upgrade commands against the same volumes.

## Automation boundary

An agent needs an explicit owner request before running installation, upgrade, rollback or other Docker-mutating commands. Agents must not read, capture or print credentials, environment files, databases, knowledge-base content, backups or generated secrets, and must not send them to another agent or service. Installing from GHCR requires no image publication.
