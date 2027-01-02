# Ancharr

**The AI-Native Homelab & `*arr` Media Command Hub.**

Ancharr is a source-available, mobile-first PWA built from the ground up on **TanStack Start**, **TanStack AI (BYOK)**, **Drizzle SQLite**, and an **authenticated MCP server**. It gives both humans and AI agents a single living control plane for:

- **Living Homelab Knowledge Base (KB):** Stores your network topology, static IPs, NAS RAID pools, physical drive bays, Docker containers, `*arr` stack, safety caveats, and runbooks in one versioned knowledge base with history, sources and undo. An AI agent you connect can read the setup recorded there, so you do not have to explain it again.
- **Authenticated MCP Server (`POST /mcp`):** Exposes `ancharr://kb/*` resources and typed homelab tools to Claude, Antigravity, Cursor, Codex, or custom agents over JSON-RPC, authenticated with revocable per-agent keys.
- **Hub AI** uses TanStack AI to stream replies from local Ollama or an explicitly authorized remote provider. In its chat, over MCP and in the CLI, every change is a plan that an admin approves in Ancharr. Two things work differently: an admin approves the start of a setup run, which then saves what it finds in Ancharr by itself, and background upkeep adds unconfirmed records without asking. Outside agents can read the inventory and propose changes for owner review.
- **Inventory and provider checks** record approved devices and existing services as unverified KB entries. Admins can run read-only provider checks on demand or at an interval they pick; new connections of the types that seldom notify are checked from the start, most of them every hour. Admins can also create a private DNS and proxy route after reviewing an exact plan. Health-check plans remain previews, and Ancharr does not control transfers.

---

## Quick Start

**Docker on a NAS or Linux host** — use the [GHCR installation guide](INSTALL.md#install-from-ghcr) to pull `ghcr.io/kryptobaseddev/ancharr:v0.37.0` for AMD64 or ARM64, create the owner and enable private HTTPS. The [release page](https://github.com/kryptobaseddev/ancharr/releases) lists published versions.

**Run from source**

```bash
cp -n .env.example .env.local
pnpm install
pnpm build
pnpm start
```

Use Node.js 22.18+ on macOS or Linux. `pnpm start` loads `.env.local` when present, listens on `127.0.0.1:3077` and serves sign-in at exactly **`http://localhost:3077`**. Open that address in a browser on the hub machine and create the owner account (see **Accounts and roles**). `pnpm dev` serves the same app at `http://localhost:3000` for development.

Start with an empty knowledge base or create the folder `kb/local`, copy `kb/templates/inventory.example.json` to `kb/local/inventory.json` and edit it before the first run. Ancharr reads the inventory and optional `kb/local/facts.json` once, on its very first start. After that, use import or the hub itself. Keep the local directory private and exclude all credentials from your notes.

**Example data:** the template inventory and the **Explore sample dashboard** view contain example records only (labelled *Sample inventory · Example records only*). Ancharr never probes those addresses, and nothing you do in the sample view is saved. Your real inventory appears after you sign in.

For container deployments, see [Docker self-hosting](#docker-self-hosting). Set `BETTER_AUTH_URL` to the exact origin people will open.

### Key Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | Public readiness; only app, status, version, timestamp and whether the knowledge base is ready, never inventory counts or MCP configuration. The status stays `ok` when only the knowledge base is unavailable |
| `GET /api/setup` | `needsSetup` is true while unclaimed and enabled |
| `POST /api/setup` | Create the first owner from a same-origin localhost or private-LAN connection, or through the explicitly configured trusted HTTPS proxy enrollment path |
| `/api/auth/*` | Better Auth sign-in, sign-out, sessions, passkeys and two-factor (used by the app) |
| `GET /api/kb` | Read the snapshot, search with `?q=<term>`, view `?format=markdown`, download `?format=export`, or read what connected servers know about recorded devices with `?format=devices` |
| `POST /api/kb` | Record a fact (`{ title, category, summary, content }`), import an export, or try again to open the knowledge base with `{ "action": "retry" }` |
| `GET /api/providers` | Read saved provider connections and their latest readings |
| `POST /api/providers` | Admin-only save, explicit read-only poll, delete, or automatic-check interval with `{ "action": "save" }`, `"poll"`, `"delete"`, or `{ "action": "schedule", "id": "<id>", "intervalMinutes": 15 \| 60 \| 360 \| 1440 \| null }` (`null` turns it off) |
| `GET /api/push` | Read the current account's browser subscriptions only (`GET /api/push?key=1` also returns or lazily creates the public VAPID key on opt-in) |
| `POST /api/push` | Explicitly enroll this browser, change its event choices, or send a user-tapped test |
| `DELETE /api/push` | Remove this browser's current-account subscription |
| `POST /mcp` | MCP server for agents with a scoped machine key; `ancharr://kb/*` resources & homelab tools |
| `GET /api/actions` | Action schemas, proposals, job status and step history |
| `POST /api/actions` | Read or propose with `{ "action": "<name>", "input": {} }`, approve with `{ "approve": "<job ID>", "planHash": "<hash>" }` or reject with `{ "reject": "<job ID>", "planHash": "<hash>" }` |
| `GET /api/ai/settings` | Selected provider, model, key status, consent and recent MCP activity |
| `POST /api/ai/settings` | Save `provider`, `model`, `cloudContextAllowed` and optionally `apiKey` or `clearKey` |
| `POST /api/ai/chat` | Streaming BYOK TanStack AI copilot with live Homelab KB context & shared tools |

KB, action, AI, provider and push endpoints require a signed-in session cookie; bearer tokens are not accepted there. Members can read KB snapshots/search and provider readings, and manage their own browser push subscriptions. KB markdown/export and writes, provider mutations/checks, and action and AI administration require the admin role. Private writes must come from the configured origin (`BETTER_AUTH_URL`), so cross-site requests are refused. Push enrollment and tests are explicit user actions; their QA uses mock transport only, with live push-service delivery not yet exercised.

### Navigation and workspace layout

Ancharr organizes the workspace into a compact shell so every view stays reachable in at most two choices on desktop, tablet, and phone:

- **Desktop and tablet rail:** Search and Notifications, then **Overview**, **Systems** (**Devices**, **Network**, **Containers**, **Apps**), **Smart home**, **Media** (**Media**, **Downloads**, **Requests**), **Routines**, **Knowledge**, **Review**, **Connections** (admin only), and **Hub AI** (admin or sample). Desktop remembers whether the rail is collapsed; tablet defaults to an icon rail that says each name on focus and hover, with a keyboard-accessible overlay.
- **Account and admin menu:** Open the avatar menu in the sidebar footer for **Account** (passkeys, authenticator, sessions) and, for admins, **Admin settings** (people and scoped MCP keys). On a phone both are under **More**.
- **Phone bottom tabs:** **Home**, **Systems**, **Media**, **Routines**, and **More**, which lists search, notifications and every page without a tab of its own.
- **Page header:** Every page has one header with its title on the left and its actions on the right, as icons on phones and tablets and with text on wide screens. The **Ask Ancharr** button is at the lower right.
- **Role boundaries:** Signed-in **members** never see **Connections**, **Hub AI**, or **Admin settings** in desktop, mobile, or search navigation.

### Accounts and roles

1. Open the exact `BETTER_AUTH_URL` in a browser. Use `http://localhost:3077` on the hub or your configured private HTTPS hostname on another device.
2. Choose a username and sign-in email, confirm a password of 12–128 characters, then optionally configure network services. The owner gets the **admin** role. [The wizard](INSTALL.md#create-the-first-owner) keeps its progress in the data volume. First-owner setup needs no setup code: open Ancharr from the Docker host, at its configured private-LAN address, or through an explicitly trusted HTTPS proxy. Keep an unclaimed hub off public/WAN routes. Creating the first owner permanently closes enrollment.
3. Public sign-up is disabled. Admins add people under **Avatar menu → Admin settings → People**, choose a role and share a temporary password privately:
   - **Admin**: manages provider settings and checks, approves proposals, exports or imports the KB, issues machine keys and makes changes.
   - **Member**: views inventory, routines, smart home, media, knowledge and saved provider readings read-only, and manages their own account and browser notification subscriptions.
   **Organizations** separate homes on one server. Each has its own devices, services, knowledge, connections, keys, approvals and history, in its own database files. Everything from before belongs to **Home**, which admins always own. Under **Avatar menu → Account → Organizations**, an admin creates more; its owners and admins then invite people by the email address of their account, group them in teams and define roles that view, or view and manage, that organization only. Being an admin of the server gives no access to an organization you are not in. Whoever manages an organization can make this server contact addresses on its network, so choose them with care.
4. **Disable** signs a person out everywhere and blocks sign-in. **Sign out** ends their sessions only. Ancharr refuses any change that would leave no active admin.
5. In **Avatar menu → Account**, add a **Passkey** and an **Authenticator** app (TOTP). Turning on the authenticator shows recovery codes once: store them offline. Each recovery code works once. After that, password sign-in asks for a code from the app or a recovery code.
6. Repeated sign-in and two-factor attempts are rate limited for a short time.
7. **Push notifications** are off until you explicitly enable them in a supported secure browser. You can choose event categories, send a test, or unsubscribe that browser. Notifications contain only a general alert, not inventory, user or device details.

### Supported systems, agent tools and boundaries

Read-only connections cover nine hub areas (every driver maps to one area in `hub_domain_status`):

| Area | Supported systems |
|---|---|
| **Network** | Technitium DNS, Pi-hole, AdGuard Home, NGINX Proxy Manager, Caddy, Traefik, Tailscale, UniFi Network, OPNsense |
| **Containers** | Docker Engine |
| **Media** | Plex, Jellyfin, Tautulli |
| **Media automation** | Radarr, Sonarr, Lidarr, Bazarr, Prowlarr |
| **Requests** | Overseerr |
| **Downloads** | SABnzbd, NZBGet, qBittorrent (5.2 or newer) |
| **Storage** | Synology NAS, UGREEN NAS (local export reader) |
| **Monitoring** | Beszel |
| **Smart home** | Home Assistant |

Three of them can also change something, each off until an administrator allows it for that connection and confirmed one at a time: approve or decline an Overseerr request, pause or resume a SABnzbd or NZBGet download, and turn on a Home Assistant scene.

A scene can also ask for a **PIN** before it turns on, for example on a shared wall tablet. An owner sets this up under **Account → Home PINs**: first a PIN for each person, then the scenes that ask for one. A PIN is an extra check; the confirmation and the sign-in stay as they are. Three wrong tries start a waiting time that grows, and after 50 wrong tries in total the PIN is switched off until an owner sets a new one. API keys, agents and impersonated sessions cannot use a PIN. PINs need `ANCHARR_MASTER_KEY` and an HTTPS address (or `localhost`). They protect scenes in Ancharr only: Home Assistant, its app and the devices do not ask for them.

Two kinds of agent work with Ancharr, with different rights. Hub AI, in the chat of a signed-in administrator, proposes changes and asks for missing details in a form; each proposal is an exact plan that waits for an admin's approval, and a change to Ancharr's own settings can be undone afterwards. Outside agents (MCP and the CLI) can only read and propose. Both use one versioned action registry, whose tools fall into four groups:

- **Read & status lookup (`read` or `propose` scope):** `hub_briefing`, `hub_review`, `findings_list`, `finding_evidence`, `routines_list`, `checkups_list` (paged with `limit`, `cursor` and `nextCursor`), `checkup_read`, `hub_domain_status`, `connections_readings` (paged with `offset`, `limit`, `totalItems` and `nextOffset`), `kb_get_context_pack`, `kb_revision`, `kb_search`, `inventory_search` (the same fields, operators, ordering and paging as the Devices, Containers and Downloads pages and `GET /api/kb?format=search`, with `list` set to `inventory`, `containers` or `downloads`; paged with `offset`, `limit`, `totalItems` and `nextOffset`), `kb_list_hosts`, `kb_list_services`, `kb_list_facts`, `onboard_device_plan`, `dns_list_records`, `proxy_list_routes`, `arr_list_services`, `overseerr_list_requests`, and `proposals_status` (answers only the proposal IDs you pass, scoped to the issuing MCP key or Hub AI surface). Saved readings always report their age and are never treated as live probes.
- **Proposal-only writes (`propose` scope):** `kb_record_fact`, `kb_add_device`, `kb_add_service`, `kb_set_network`, `custom_check_propose`, `routine_configure_propose`, `findings_acknowledge_propose`, `routines_run_propose`, and `overseerr_review_request`. Each returns a pending proposal ID that an admin must approve in **Hub AI** before any change takes effect.
- **Hub AI only (never MCP or the CLI):** connections without their keys, connection checks and their schedule, notification choices, the setup guide, setup runs, its own notes and preferences, removals, knowledge imports, private routes and Tailscale tags. Every change asked for in the chat waits for an admin's approval. For a setup run, that approval is for the start: the run then saves what it finds in Ancharr by itself.
- **Human-only in Ancharr (never exposed to Hub AI, MCP, or the CLI):** first-run setup, entering credentials, user and role management, issuing/revoking MCP keys, AI provider and BYOK key settings, and approving proposals.

### Set up your network

Setup shows the network it will scan, proposed from what Ancharr already knows and from the address your browser comes from. Nothing is scanned before you select **Start setup**. It opens common ports, reads pages that need no sign-in and never guesses passwords. It records devices and services, connects what needs no key, and asks you for keys and for what it cannot decide. It works without an AI model.

- You can pause, resume or cancel a run. It goes on after a restart.
- Changes to other systems, such as DNS or a reverse proxy, are shown as a plan and wait for your approval.
- **Undo** takes back what the run changed in Ancharr. It keeps what you changed since, and it does not change other systems.
- A run stops recording after 2,000 changes.

### Approved networks and "Never contact"

Starting setup approves its network for this scan and for later checks. **Connections → Networks Ancharr may contact** lists every approved network with who approved it and when.

- **Remove** stops scans there, and connections a scan found there. Connections you saved by address keep working. If a wider approved network also covers it, Ancharr adds it to **Never contact**.
- **Never contact** also stops connections you saved by address, whatever else you approve, until you allow it again.
- Before you confirm, the screen names the connections that stop and those that keep working. A request already under way still ends by itself.
- **Behind a reverse proxy:** Ancharr may reach an app by its name, through the proxy. "Never contact" for the app's own address stops that connection too, as far as Ancharr knows from the proxy or a scan where the name leads. If it cannot tell, it says *Ancharr cannot tell where … leads* before you confirm. Remove that connection if it is this device.
- **A proxy with a default app:** If your proxy sends requests without a name to a device you ruled out, rule out the proxy too, or give it no default. Ancharr cannot see this from outside.
- If you exclude all the DNS servers Ancharr is set to use, its scans look up no names.

### Checks after setup, and what you are told

Three routines keep the records true, only inside the networks you approved. You can turn each off under **Routines**.

- **Device check** (hourly) looks at recorded devices and services, and asks the ones that are always on for a sign of life every 10 minutes.
- **Network scan** (daily, at night) looks for new and moved devices.
- **Knowledge upkeep** (daily) keeps an overview page and finds duplicates.

For a service known only by a name behind a proxy, without a saved connection, Ancharr watches the proxy, not the app.

**Whole-home checkup** (only when an administrator starts one, under **Review**) runs the local checks over what is already saved and keeps the result under its date. It lists up to 200 findings, the most severe first, each with its evidence, how sure it is and a next step for you to review, and counts the rest. It also names each source that was out of date, unavailable or not covered. It contacts no device and changes nothing on your network. Hub AI can open earlier checkups again, but cannot start one.

Entries you confirmed are not overwritten; Ancharr asks you. A model only explains what changed, within a daily token limit you set (20,000 by default).

| What happens | When you are told |
|---|---|
| A device that should always be on stops answering | Usually after 10 to 20 minutes, at most about 35 |
| A single service stops, its device still answers | It is seen by the hourly device check, so this can take more than an hour |
| Ancharr runs, but its sign-of-life checks do not finish | After about an hour |
| Only the full device check does not finish | After about two intervals, two hours by default |
| Ancharr runs, but its automatic checks do not run at all | Not by an alert: **Overview** says *Automatic checks are not running. Restart Ancharr.* |
| Ancharr is off, its database fails, or the program is blocked | **Nobody is told** |

The times are calculated from the check intervals, not measured in real homes. The longest one is also tested in a simulation. Alerts appear in the briefing. They reach your phone only if you turned on push notifications in that browser, and they never contain a name or an address. Alerts for new devices are off unless you turn them on. Ancharr decides by itself which devices are always on; you can change that under **Expected to be always on**. For Home Assistant, Radarr, Sonarr, Lidarr, Prowlarr and a NAS export that lists them, it reads when the last backup succeeded and warns when one is late or a later attempt failed. It can only notice this when it checks the connection, so turn on automatic checks for these connections. A date it cannot see is shown as not known, never as fine.

### Machine keys for agents (MCP)

Admins issue agent credentials in the app under **Avatar menu → Admin settings → Scoped MCP keys → Issue MCP key**. The key is shown once; copy it straight into the agent's configuration. Keys start with `ak_`, expire after 1 to 365 days (30 by default) and allow 120 requests per minute.

- **read**: `ancharr://kb/*` resources and read-only tools.
- **propose**: read, plus proposals that an admin must approve in **Hub AI**.

No key can approve proposals, change settings, sign in or reach the owner endpoints above. Revoke a key under **Active keys**. A key stops working immediately when it is revoked or expires, or when the admin who issued it is disabled, demoted or removed. Agents send the key to `POST /mcp` as `Authorization: Bearer <key>` or `x-api-key: <key>`. Only give a key to a client you trust to read the entire KB.

Unless you turn on [sign-in for agents](#sign-in-for-agents-oauth), `/mcp` accepts only these keys. The former shared `ANCHARR_MCP_TOKEN` and `ANCHARR_MCP_LEGACY_SCOPE` environment variables are ignored: issue a scoped key for each agent instead.

### Sign-in for agents (OAuth)

An MCP client that supports OAuth can sign in instead of holding a key. This is off by default, and machine keys work the same either way. Set `ANCHARR_OAUTH_PROVIDER_AUTH=true` and restart; a client then finds everything else from `<BETTER_AUTH_URL>/mcp`. There are two ways to let a client in:

- An owner adds it under **Admin settings → OAuth clients and resources** and chooses its MCP server access.
- An owner lists the HTTPS origins whose clients may introduce themselves, such as `ANCHARR_OAUTH_CLIENT_METADATA_ORIGINS=https://client.example.com`. Ancharr then fetches the client's own description (a Client ID Metadata Document) from that origin, and from nowhere else.

Each connection is allowed on a consent page by someone who manages the open organization, and reaches only that organization. It can hold `ancharr:mcp:read` and `ancharr:mcp:propose`, which match the **read** and **propose** scopes of a key: no connection can approve a proposal. Access tokens last 5 minutes and work only at `/mcp`. A client that also asks for `offline_access` renews them by itself; one that does not has to ask the person again. A connection ends at once when the person ends it under **Connected applications**, when an owner revokes the application, or when the person no longer manages the organization. Clients can bind their tokens to a key of their own (DPoP), and an owner can require that for an application they add.

### Command line for humans and agents

`scripts/ancharr.mjs` exposes precisely the MCP tools and resources advertised for the supplied key's scope. It adds no local shell access, owner endpoint access, credential fallback or implicit approval. Read tools return existing data. Proposal tools create pending changes that an admin must review and approve in **Hub AI**.

Run `pnpm install --frozen-lockfile` once before any CLI command, including help, because the executable loads MCP protocol constants from the existing SDK.

Set `ANCHARR_MCP_URL` to the full MCP endpoint and `ANCHARR_MCP_KEY` to an existing scoped key through your shell or secret manager. The CLI accepts credentials only from that environment variable and never prints, logs or stores them. HTTPS is required except for loopback URLs. Redirects are refused so the key cannot be forwarded to another endpoint.

```bash
export ANCHARR_MCP_URL=https://ancharr.home.example/mcp
export ANCHARR_MCP_KEY

# Help works without credentials.
node scripts/ancharr.mjs help

# Discover operations and inspect the server-provided input schema.
node scripts/ancharr.mjs tools list
node scripts/ancharr.mjs tools inspect kb_list_hosts

# Tool arguments are one JSON object on stdin.
printf '%s\n' '{}' | node scripts/ancharr.mjs tools call kb_list_hosts
printf '%s\n' '{}' | node scripts/ancharr.mjs tools call hub_briefing

# List resources and read the compiled KB context pack.
node scripts/ancharr.mjs resources list
node scripts/ancharr.mjs resources read ancharr://kb/context
```

A key with **propose** scope also advertises proposal tools. Here is a complete step-by-step workflow from a saved reading through a proposed custom check to a reviewed result (using synthetic names):

```bash
# 1. Inspect saved container area status and page saved readings (never contacts live providers).
printf '%s\n' '{"domain":"containers"}' | node scripts/ancharr.mjs tools call hub_domain_status
printf '%s\n' '{"kind":"container","limit":50,"offset":0}' | node scripts/ancharr.mjs tools call connections_readings

# 2. Propose a custom check over those saved readings (returns a pending proposal id).
printf '%s\n' '{"title":"Media container stopped","severity":"warning","match":{"driver":"docker","kind":"container","name":"plex"},"when":{"field":"status","op":"not-equals","value":"running"}}' | node scripts/ancharr.mjs tools call custom_check_propose

# 3. An admin reviews the exact plan in Hub AI -> Needs your review and selects Approve and apply.
#    No CLI or MCP key can approve its own proposal.

# 4. Check the reviewed result by the returned proposal id (scoped to this issuing key only).
printf '%s\n' '{"ids":["00000000-0000-4000-8000-000000000001"]}' | node scripts/ancharr.mjs tools call proposals_status

# 5. Propose running local routines over saved data or read the updated briefing and evidence.
printf '%s\n' '{}' | node scripts/ancharr.mjs tools call hub_briefing
```

You can also propose a knowledge-base fact with the same review flow:

```bash
printf '%s\n' '{"title":"Backup verification","category":"runbook","summary":"Check the offline archive","content":"Verify the offline archive before replacing the NAS pool."}' | node scripts/ancharr.mjs tools call kb_record_fact
```

Successful commands write `{ "result": ... }` to stdout. Tool calls that return `result.isError` still write that result and exit 1. Local and MCP failures write `{ "error": { "code": ..., "message": ... } }` to stderr. Exit 0 means success, exit 1 means an MCP request or tool failed, and exit 2 means wrong usage, configuration or JSON input, or a tool name this key does not offer. Unknown or unadvertised tool names are never sent to `tools/call`.

Each HTTP request has a 20-second deadline. Tool input must be piped or redirected as one JSON object of at most 256 KiB, matching the server's request-body limit. Interactive stdin without an object is rejected immediately. Streaming input decodes UTF-8 across chunk boundaries.

### Reaching the hub from other devices

Keep `pnpm start` on loopback and put an HTTPS reverse proxy in front of it with a real hostname (for example `https://ancharr.home.example`). Set `BETTER_AUTH_URL` to that exact HTTPS address in the shell or container environment before starting. Passkeys need HTTPS on a hostname, and sign-in cookies become HTTPS-only automatically. Open this same address for first-owner setup and sign-in.

When you configure the reverse proxy:

- Restrict access to trusted devices and terminate HTTPS at the proxy. Forward to host loopback or over a dedicated Docker network. The default Docker bind is loopback. Direct LAN first-owner setup is available only when `ANCHARR_BIND_ADDRESS` is set to the host's exact private LAN IP; never use `0.0.0.0` or a public address.
- Send `Strict-Transport-Security: max-age=31536000` from the proxy. Ancharr adds HSTS only to requests it receives over HTTPS, and behind a TLS-terminating proxy it sees plain HTTP.
- Use one exact origin. `BETTER_AUTH_URL` must match the address in the browser exactly: scheme, hostname and port, with no trailing path. Sign-in and state-changing requests from any other origin are refused.
- Preserve the original `Host` including any nonstandard port and overwrite `X-Forwarded-Proto` with `https` at the HTTPS listener. Keep request bodies out of logs.
- Let the proxy add the client's address to `X-Forwarded-For`, and put the proxy and Ancharr on one Docker network. Ancharr then asks an administrator once whether that container is your proxy; after a yes, failed sign-ins count for each client address, without a restart. Until then everyone behind the proxy shares one count. For any other setup, set `ANCHARR_TRUSTED_PROXIES` to the proxy's address as Ancharr sees it; it wins over the answer. See [INSTALL.md](INSTALL.md#enable-remote-https-access).
- A fresh hub accepts its first owner from same-origin localhost or private-LAN access, or through an explicitly configured trusted HTTPS proxy only when the proxy-reported address is private. Compose passes `ANCHARR_BIND_ADDRESS` to the app: loopback publication permits localhost traffic from the exact container default gateway, while a specific private bind permits private peers. Wildcard, public, and unknown binds are refused for first-owner setup. No setup code is created for new installations; the first eligible local peer can claim an unclaimed hub, so keep its port off the public internet.

### Docker self-hosting

The supplied Compose configuration runs one Ancharr instance on a single host. Keep a single writer for each SQLite database. For prebuilt images follow [INSTALL.md](INSTALL.md), including its registry upgrade procedure. The commands below build locally.

`Dockerfile` builds a multi-stage `node:22-bookworm-slim` image using the official multi-arch `ghcr.io/pnpm/pnpm:12.6.0` binary (avoiding Node 22 Corepack mismatches with pnpm 12) and `pnpm install --frozen-lockfile` (honoring `pnpm-workspace.yaml` `allowBuilds`), compiles the self-contained Nitro Node server (including the traced native `better-sqlite3` addon), ships `LICENSE` and `THIRD_PARTY_NOTICES.md` inside `/app`, and runs as non-root `node` (UID/GID `1000`) with a built-in `HEALTHCHECK` against `GET /api/health`. `.dockerignore` uses a strict allowlist so `.env*`, `data/`, `kb/local/`, `.git/`, unused `public/drizzle.svg`, and test files never enter the build context.

#### Single-host Compose (loopback-only)

`compose.yaml` binds **only** host loopback (`127.0.0.1:3077:3077` by default, configurable via `ANCHARR_PORT`), defaults `BETTER_AUTH_URL` to `http://localhost:3077` (matching `ANCHARR_PORT` when overridden, e.g. `http://localhost:4077`), passes through optional `VAPID_*` push settings without defaults, mounts persistent named `/data` and `/kb` volumes, drops all Linux capabilities, and runs with a read-only root filesystem:

```bash
# For NAS setup, set BETTER_AUTH_URL to your private HTTPS origin before startup.
docker compose up -d --build
```

- Use a hostname for passkeys. For direct local HTTP, match the port in `BETTER_AUTH_URL` to `ANCHARR_PORT`.
- Persist `/data` (`ancharr.db`, the live knowledge base `akb-primary.db`, `knowledge-backups/`, `organizations/` with the same two databases for each further organization, auto-generated `.better-auth-secret`, and optional `.web-push-vapid.json`) and `/kb` (optional local files for the first start). Named volumes are required for `scripts/upgrade-local.sh`'s non-destructive versioned-volume rollback. Keep `/data` on a local disk, never on an NFS or SMB share: SQLite's file locks are not reliable there, and Ancharr's databases depend on them. On Unraid, prefer a path on the cache or one disk, such as `/mnt/cache/appdata`, over `/mnt/user`.
- Keep `ANCHARR_MASTER_KEY` out of the `/data` volume and back it up separately.

#### First-owner setup

Open your [private HTTPS address](#reaching-the-hub-from-other-devices) or direct localhost URL. The first eligible account becomes the owner; public sign-up stays disabled. See [first-owner setup](INSTALL.md#create-the-first-owner).

#### Guided setup and review

1. In **Overview**, select **Open setup**. The button reads **Resume setup** once you have started. Setup finds and connects your network and ends with a report you can undo; see [Set up your network](#set-up-your-network). To work through a checklist instead, select **Set up by hand** and choose goals. Its progress uses saved inventory, dated provider checks, and configured AI/MCP state. An earlier successful check does not prove current health.
2. Under **Connections**, save only authorized providers and select **Check**. **Suggestions from connected sources** uses saved readings without scanning or auto-saving. Review timestamps, evidence, matches, and uncertainty. Fresh candidates can prefill **Add Device** or **Add Service**. An admin must still review and approve each change.
3. Hub AI is optional. Choose a local Ollama model, a cloud provider with your own key, or skip. Opening settings does not contact a provider. Cloud chat and other remote models require explicit consent because your conversation and allowed homelab context are sent to the provider.
4. Start agents with a **read** MCP key. Confirm a `hub_briefing` read under **Recent activity** on the **MCP server** page of Hub AI. Use a **propose** key only when an agent should draft changes for admin approval. No MCP key can approve a proposal.
5. Export the destination before importing a knowledge base. Review additions, updates, preserved records, network changes, duplicates, and conflicts. Acknowledge warned changes. Confirmation writes only if the knowledge base is unchanged since the preview.

#### Local staged upgrades, backups, and non-destructive rollback

Because Ancharr uses SQLite (`better-sqlite3`) in WAL mode, **two containers must never write to `/data/ancharr.db` at the same time**. Concurrent dual-writer cutovers risk WAL/SHM corruption and conflicting startup migrations. `scripts/upgrade-local.sh` enforces a local-only Docker context, keeps builds and disposable smoke checks zero-downtime, and uses versioned candidate volumes so original volumes are never overwritten:

1. Validates local-only Docker context, loads previously promoted volume/port/URL settings from `./data/backups/ancharr/active-volumes.env` when not overridden, checks port/URL agreement, and pins the previous image ID plus `/data` and `/kb` named volumes before any build or tag changes.
2. Builds the candidate image (or uses local `ANCHARR_IMAGE` when `SKIP_BUILD=1`) and smoke-tests it on `http://127.0.0.1:13077/api/health` (configurable via `SMOKE_PORT`) using `--pull never` and isolated `tmpfs` `/data` + `/kb` mounts (never reads or prints setup secrets or container logs, never uses real credentials, and cleans up only the captured smoke container ID).
3. Stops `ancharr` cleanly (failing closed on `stop`/`ps` errors), runs `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA quick_check`, and saves `0600` archives (`data.tar.gz`, `kb.tar.gz`, `rollback.env`) under gitignored `./data/backups/ancharr/<timestamp>`.
4. Seeds fresh versioned candidate volumes (`<base>_v<timestamp>`) from the backup without modifying the original volumes, starts `ancharr` on the candidate volumes with `--no-build --pull never`, verifies `http://127.0.0.1:3077/api/health` (or the configured `ANCHARR_PORT`), including that the knowledge base is ready, and then atomically updates `active-volumes.env`.
5. On any post-stop error or failed health check, automatically restarts the pinned local image ID on the **intact original volumes** with `--no-build --pull never`, restores `active-volumes.env`, preserves all valid backups, and re-verifies `/api/health`.

Rollback starts the previous image again on the original volumes. It needs both to still exist and does not unpack the archives. It does not merge later writes from candidate volumes. Export or back up any post-cutover changes you need before a manual rollback.

```bash
./scripts/upgrade-local.sh --dry-run
./scripts/upgrade-local.sh
# Manual rollback to the intact original volumes recorded in a backup directory:
./scripts/upgrade-local.sh rollback ./data/backups/ancharr/<timestamp>
# Reuse the latest promoted volume names for subsequent manual compose commands:
docker compose --env-file ./data/backups/ancharr/active-volumes.env ps
```

#### Multi-arch builds (`linux/amd64` and `linux/arm64`)

Use Docker Buildx to build locally for your host architecture (`--load`) or produce a multi-arch OCI archive without pushing to a registry:

```bash
# Single-host local image:
docker buildx build --load -t ancharr:local .

# Multi-arch OCI archive (amd64 + arm64, local file output only):
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --output type=oci,dest=./ancharr-multiarch.oci.tar \
  -t ancharr:local \
  .
```

### Secrets and backups

- Better Auth creates its tables in the same SQLite database on start. Without `BETTER_AUTH_SECRET`, Ancharr generates a random secret once and saves it beside the database as `.better-auth-secret` (readable only by its owner).
- Back up the whole data folder, or at least the database (`data/ancharr.db` by default) and the live knowledge base (`data/akb-primary.db`), each with its `-wal` file (or use `sqlite3 <file> ".backup <copy>"`), together with `.better-auth-secret` and, if you made further organizations, the whole `data/organizations` folder. Deleting an organization leaves its files there. Always restore the two databases from the same backup. Ancharr opens a knowledge base that is only older and tells administrators from when on changes are missing; it refuses one that does not match its database. The first start after upgrading from 0.3 imports your existing knowledge once: it saves a copy in a new, dated folder under `data/knowledge-backups`, verifies the import, then removes the old tables. From then on AKB (0.8.1) is the only knowledge base. Ancharr never replaces or removes those copies. Records that are not valid are left out and offered as a file in Knowledge. If the import cannot finish, nothing is changed, the rest of Ancharr starts, and the hub shows the reason and a retry. If an older release runs on this data afterwards, what it changed is kept for your review in Knowledge. There is no way back from inside Ancharr; to return to 0.3, use the upgrade script's `rollback`, or restore the whole data folder from before the upgrade. Store them privately, encrypted, and never in Git or chat. Replacing the secret signs everyone out and invalidates two-factor recovery data.
- Unless `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` are supplied, Ancharr generates `.web-push-vapid.json` beside the database with owner-only permissions. Back it up privately with the database; replacing the keys requires browsers to enroll again.
- Keep `ANCHARR_MASTER_KEY` in a separate backup from the database (see **Configure Hub AI**).
- Nobody supporting Ancharr needs your secrets, keys, recovery codes or database. Never paste them into issues, chats or AI conversations.

### More ways to sign in

Your password and passkeys always keep working. Everything else is off until an administrator turns it on under **Admin settings → Sign-in methods & identity providers**. Nobody can create an account by themselves: first invite the person, then they connect the new way of signing in to their account.

**Example: sign in with Google**

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials), create an *OAuth client ID* of the type *Web application*.
2. As the *authorized redirect URI*, enter `https://ancharr.example.com/api/auth/callback/google`, with your own address. Admin settings show the exact address to copy.
3. In Ancharr's Admin settings, open **Google**, paste the client ID and client secret, and turn it on.
4. Each person signs in as usual once and presses **Link Google** under **Account → Access links**. After that, the Google button works for them.

Authentik, Keycloak and others work the same way: add them under *Generic OAuth / OIDC provider*, press **Validate**, then **Enable**. If a provider makes trouble, press **Disable**; it takes effect at once.

**Example: codes or links by email**

Ancharr does not send email itself. It hands each message to an address of yours, for example a small workflow in n8n or Node-RED that sends it on. Enter that address as *Email webhook URL*. Ancharr sends it a `POST` with this content, and with `Authorization: Bearer <token>` if you set a token:

```json
{
  "kind": "email-otp",
  "to": "person@example.com",
  "subject": "…",
  "text": "…",
  "from": "ancharr@example.com"
}
```

Any answer from 200 to 299 counts as sent. Each person must first confirm their address under **Account**. Text messages work the same way, with `kind`, `to`, `code` and `from`; they confirm a phone number or reset a password. People then sign in with phone number and password.

### Sign-in reference for administrators

Ancharr uses Better Auth (`1.7.31`) with closed enrollment (`disableSignUp: true`), server-owned roles, fresh-session step-up (`ANCHARR_SESSION_FRESH_AGE`), passkeys (`ANCHARR_PASSKEY_USER_VERIFICATION=preferred` by default), local TOTP QR + encrypted recovery codes + 30-day trusted-device option, verified email & self-service recovery, safe account deletion with final-method & last-admin protection, admin user/session management, and optional shared SQLite rate-limit storage (`ANCHARR_RATE_LIMIT_STORAGE=database`). HIBP breached-password checking defaults to `disabled` in all environments so a self-hosted hub makes zero external calls unless opted in.

Every optional sign-in method and external provider is **plug-and-play in Admin settings → Sign-in methods & identity providers** (and discoverable in first-run **Getting started**) with zero hardcoded keys, encrypted secret storage in SQLite, and live runtime reload without restarting — or declaratively via environment variables (all off by default, documented in `.env.example`):

- **Identifiers & passwordless**: Username login, sample-only anonymous guests, hashed Magic Links, hashed Email OTP, hashed Phone/SMS OTP, multi-session switching, Email/SMS delivery webhooks, and bot protection (Turnstile, reCAPTCHA, hCaptcha, CaptchaFox, Vercel BotID).
- **36 built-in social OAuth providers**: Configure any of the 36 built-in providers (GitHub, Google, Apple, Microsoft, Discord, GitLab, Cognito, TikTok, etc.) live in **Admin settings → Sign-in methods & identity providers**, or via `ANCHARR_OAUTH_<PROVIDER>_CLIENT_ID` and `_CLIENT_SECRET` on non-Docker installs (`compose.yaml` does not pass per-provider `ANCHARR_OAUTH_*` variables; Docker installs configure OAuth providers directly in **Admin settings**). Callback URL: `<BETTER_AUTH_URL>/api/auth/callback/<id>`. OAuth tokens are encrypted at rest, external role claims are ignored, and implicit account linking is disabled (explicit linking from a fresh signed-in session only).
- **Generic OAuth & OIDC**: Configure any custom OIDC/OAuth2 provider or official helper (Auth0, Gumroad, HubSpot, Keycloak, LINE, Microsoft Entra ID, Okta, Patreon, Slack, Yandex) live in **Admin settings → Sign-in methods & identity providers** (requires discovery validation before enabling, secrets stored encrypted) or via `ANCHARR_GENERIC_OAUTH_PROVIDERS`.
- **One Tap & OAuth Proxy**: Opt-in Google One Tap and dedicated-secret OAuth Proxy (`ANCHARR_OAUTH_PROXY_SECRET`, strictly distinct from `BETTER_AUTH_SECRET`). Standard redirect OAuth sign-in is used for all providers without loosening COOP/CSP headers.
- **Sign in with Ancharr**: Ancharr can be the OAuth 2.1 and OpenID Connect provider for your own applications. Set `ANCHARR_OAUTH_PROVIDER_AUTH=true` (off by default) and restart; the issuer is `<BETTER_AUTH_URL>/api/auth`. Owners add, revoke and delete applications in **Admin settings → OAuth clients and resources**, and each person sees and ends those they allowed under **Connected applications** in the account settings. A new application asks each person for consent; only a confidential web application used for sign-in alone may skip that. One that skips it is not in the person's list, and only an owner can end it. Its tokens open nothing in Ancharr's own API except `/api/oauth/resource`, a read-only status for applications an owner allows it to, and [the MCP server](#sign-in-for-agents-oauth) for applications linked to it.
- **Devices without a keyboard**: A device can show a short code that a signed-in person types at `<BETTER_AUTH_URL>/device`, checks, and approves or denies (RFC 8628). Off by default. `ANCHARR_DEVICE_AUTH_OAUTH=true` gives OAuth clients an owner added with the device grant scoped tokens; `ANCHARR_DEVICE_AUTH_SESSION_CLIENTS=<name>` signs the named device clients in with a full session and needs `ANCHARR_BEARER_AUTH=true`. The page shows who asks and for what, and nothing is approved by opening a link.
- **MFA note for external OAuth providers**: Like passkeys, external OAuth sign-in delegates primary authentication to the linked identity provider and does not prompt for Ancharr's local password TOTP step. Enable MFA directly on any external OAuth/OIDC provider you link to your Ancharr account.

#### Activating and rolling back live external providers

1. Configure provider credentials only in **Admin settings → Sign-in methods & identity providers**, `.env.local`, or your container secret manager (never in source control, logs, or chat).
2. In a source checkout (the script is not in the container), run `node scripts/verify-live-auth-provider.mjs --dry-run` to inspect env-configured providers and exact callback URLs without printing any secret.
3. For Generic OAuth/OIDC providers, click **Validate** before **Enable**; then link the provider to your existing account in **Account → Access links** (requires a fresh session) and verify closed enrollment refuses unknown users.
4. **Rollback**: click **Disable** or **Remove** in **Admin settings → Sign-in methods & identity providers** (takes effect immediately without restart), or unset env variables and restart. Password and passkey sign-in always remain intact.

### Configure Hub AI (BYOK and no-key mode)

Built-in routines, evidence inspection, and quick manual actions work locally with no AI provider or API key configured. When you want conversational assistance:

1. For local chat, start Ollama at `http://127.0.0.1:11434` and install `llama3.2` or select another installed model in **Hub AI → Provider settings**. Set `OLLAMA_BASE_URL` to the server origin when running on another host. Use a trusted local endpoint and a local model to keep the inventory on the hub.
2. To save provider keys, generate a separate 64-character hexadecimal `ANCHARR_MASTER_KEY` with `openssl rand -hex 32` and restart Ancharr. SQLite stores the saved keys encrypted with AES-256-GCM. Back up the master key separately from the database. Restore the original key with the database, or re-enter provider credentials after replacing the master key.
3. Select Anthropic, OpenAI or Gemini, choose a model and supply its API key. Alternatively, supply a server environment key as shown in `.env.example`. A saved key takes priority. Removing it restores the environment fallback.
4. Remote chat is disabled until you explicitly allow sharing and save the selection. This sends the conversation, compiled inventory, operational notes and tool results to that provider. The same consent applies to non-loopback Ollama endpoints and models identified as cloud models. Clear the checkbox and save to disable new remote calls.

### Review changes

In **Hub AI**, refresh activity and expand a pending proposal to review its actor, target and exact input. **Approve and apply** authorizes that plan, for 30 minutes from creation for most of what Hub AI proposes in its chat, and usually five minutes for anything else; knowledge changes that Ancharr's own setup holds back for you wait up to seven days. Changed targets or expired plans require a new proposal. After **Reject**, assistants and MCP clients cannot propose exactly the same again for a day; what an administrator asks for in the Hub AI chat is not held back. The hub records outcomes and steps in SQLite. AI and MCP clients cannot approve their own requests.

### Transfer a knowledge base

In **Knowledge base**, select **Export** and keep the JSON file private. It contains topology and operational notes. Provider credentials and AI settings stay on the original hub.

Export the destination first. Select **Import**, choose the source JSON file and review the additions, matched updates, unchanged and preserved records, network changes, duplicates and conflicts before confirming. Blocking conflicts prevent import. Matched updates, network changes and duplicate warnings require acknowledgement. Confirmation rechecks the current knowledge base and requires a new review if it changed. The import merges matching records by stable ID or fact slug, and unlisted records and omitted fields remain. API clients can send `{ "action": "import", "data": <exported JSON object> }` as JSON to `POST /api/kb`. The complete request must fit within 4 MiB.

---

### Read provider connections

Admins add local provider connections under **Connections**. Members can read the saved readings. Selecting **Check** runs an explicit, read-only poll of that provider's documented status or activity endpoints. Whether a new connection is checked by itself depends on its type (table below; for every type a connection that stops or works again can notify too). Connections saved before this version keep their setting, and one press under **Connections** turns the checks on. Ancharr forgets device names from AdGuard Home, Pi-hole, Technitium, UniFi, OPNsense and Home Assistant a day after their last check. Admins pick another interval (15 minutes, hourly, every 6 hours or daily) under **Automatic check**; **Off** stops the checks. The production server runs at most two due checks per minute, never overlaps them, backs off after failures (up to 4 hours for types that are checked from the start, up to one day for others, and never sooner than the chosen interval) and discards a reading if the saved address or credentials changed during the check. Scheduled checks use the same read-only poll, are audited as `provider-schedule` (a server that keeps failing once, until it answers again), and their latest status appears under **Knowledge base → Live provider readings** without changing inventory or facts. Saving a connection stores its Ancharr configuration, and credentials are encrypted when `ANCHARR_MASTER_KEY` is configured. Polling does not create DNS records, proxy routes, containers, transfers or provider configuration changes. Opt-in per-server Overseerr request accept/decline is included only behind explicit admin review and a fresh matching request (verified with synthetic test cases only, and real providers are unverified).

| Type | New connection | One check | What else can notify you |
| --- | --- | --- | --- |
| AdGuard Home, Pi-hole, Technitium | Every hour | Reads zones or rewrites and known devices with the saved key or password, in up to 12 requests. Pi-hole is signed in to and out of each time. | In AdGuard Home, protection that is paused, stopped or on again |
| UniFi Network | Every hour | Reads the sites, connected devices, and UniFi equipment in networks where a device is connected, of up to five sites with the API key, in up to 17 requests. The key can do what the account that made it can do; Ancharr only reads. | A site is added or removed |
| OPNsense | Every hour | Reads the ARP table with the API key and secret, once plain and once with names, which OPNsense looks up in your DNS. The key's user needs only the privilege "Diagnostics: ARP Table". | Nothing more |
| NGINX Proxy Manager, Caddy, Traefik | Every hour | Reads the routes in one to three requests. NGINX Proxy Manager is signed in to each time, Traefik only where a password is saved, Caddy never. | Nothing more |
| Docker connector | Every hour | Lists the containers, then reads the use of the first 20 running ones, in up to 42 requests, with the token if one is saved | A container starts, stops, is replaced or changes health |
| Synology, UGREEN | Every hour | Reads one status file, with the token if one is saved | A drive, pool or volume changes state |
| Bazarr, Prowlarr | Every hour | Up to three requests with the API key | In Prowlarr, a health warning appears or goes |
| Overseerr | Every hour | Reads waiting requests with the API key, then the titles and target servers of up to 50 of them, in up to 57 requests. For the servers Overseerr asks Radarr and Sonarr. | A request arrives or is decided |
| Beszel | Every 15 minutes, because its traffic chart covers only the last hour | Signs in, then reads systems and traffic | A system goes down or comes back |
| Tailscale | Off | One request to the Tailscale service on the internet | Every phone or laptop that goes offline or comes back |
| Radarr, Sonarr, Lidarr, SABnzbd, NZBGet, qBittorrent | Off | A few requests with the API key or password. qBittorrent may block Ancharr's address after many tries with a wrong key. | Every change in the downloads, a paused or resumed queue, and health warnings |
| Plex, Tautulli, Jellyfin | Off | Reads playback and library counts with the token or API key, in up to 14 requests | Every start, pause or end of playback |
| Home Assistant | Off, because it counts a check with an expired token as a failed sign-in and may block Ancharr's address | Reads all states, or rooms, with the token. If you turn on **Read network devices**, it also reads the names and addresses of devices your router reported as home. That and rooms need an administrator token: with any other token each check counts as a failed sign-in. | A listed device is added or removed |

UniFi Network and OPNsense are read as their makers document it, and tested only against simulated routers so far. That a UniFi controller without UniFi OS answers the same way is an assumption.

A connection that setup saves by name, or over HTTPS at a private address, always goes to the address a scan found, and only while that address is in a range you approved. Before Ancharr sends a credential over HTTPS, it checks the server's certificate on that same connection. A valid certificate is accepted, including a renewed one with a new key. Any other certificate, such as a self-signed one, must have the key Ancharr recorded, or nothing is sent and you are asked to confirm the connection again.

If you run your own certificate authority, add its root so your renewals count as valid. Set `NODE_EXTRA_CA_CERTS` to the path of the root certificate in PEM format in the shell or container environment before starting Ancharr, and mount that file read-only when you use Docker.

### Record devices and existing services

**Add Device** and **Add Service** validate inventory IDs, addresses and ports against the saved KB, then create a pending action. Only admin approval writes the entry, which remains **Unverified**. Services can be recorded only on an existing, non-planned device.

The hostname, DNS, reverse-proxy and health-check panels in these forms are previews only. Approval records the inventory entry without contacting the device or service and without changing DNS, proxy, network or container state. To create a DNS record or proxy host, use the separate private route flow below.

### Create a private route

On a fresh hub, open **Local network** on the overview. Enter the private zone (for example `home.arpa`) and, if you use a reverse proxy, its private IPv4 address. Review and approve the network profile. You can add the proxy address later. This records inventory, leaves DNS and proxy settings unchanged and protects existing values from replacement.

Admins can give a recorded device or service a private hostname under the inventory zone. Route setup takes four steps, which are configure, preview, review the exact plan, and approve. The admin picks the recorded target, one lowercase hostname label and the saved connections to use. The server derives the full hostname, IP address and plan from saved records. It never accepts a provider URL, API token, custom zone or proxy configuration, and it never scans the network.

You need the following before you start.

- A saved Technitium DNS connection whose API token can read and add records in the inventory's primary zone. The inventory needs a private zone.
- For the optional HTTPS proxy, which is off by default, a saved NGINX Proxy Manager connection that is the inventory's private ingress. Its account must be able to read and create proxy hosts. Ancharr cannot sign in to accounts that use two-factor sign-in, so keep two-factor on and create DNS-only routes in that case. Choose an existing certificate that covers the hostname and has not expired, because Ancharr never issues certificates. Also choose an existing access list that is strictly LAN-only, with private RFC 1918 allow rules, no password-or-IP bypass and a final deny-all. NGINX Proxy Manager appends the final deny-all when the list has client rules.
- Instead of NGINX Proxy Manager, the proxy can be a saved Caddy connection at the inventory's private ingress. This is off until the server sets `ANCHARR_CADDY_ROUTE_ENDPOINT`, `ANCHARR_CADDY_ROUTE_TOKEN` and `ANCHARR_CADDY_ROUTE_CONNECTION` (see `.env.example`). The endpoint is a separate HTTPS front for Caddy's admin API on that same address, which answers a missing or wrong key with 401 and a Bearer challenge for reads and for changes, and passes `Etag` and `If-Match` through; Ancharr checks that before it sends the key. `ANCHARR_CADDY_ROUTE_CONNECTION` names the one saved connection the endpoint stands for. That is the owner's statement: Ancharr cannot prove that two addresses reach the same Caddy, reads and writes routes only at the endpoint, and refuses a route for any other connection. The saved connection keeps no key. The admin endpoint always needs a Node-trusted certificate; when the saved connection has a certificate pin, that certificate must also have the pinned public key. Ancharr adds one route for the exact hostname, under an id of its own: private RFC 1918 client addresses reach one plain HTTP upstream, every other client gets 403. Caddy applies it only if its configuration is still exactly what Ancharr read. The route is written before the DNS record. As a cross-check that can only refuse, the saved connection must show the same servers as the endpoint before the write and again after it; otherwise no DNS record is created and nothing is recorded. Ancharr refuses when Caddy already answers for the name, when the server on port 443 is not the only one, listens on anything but TCP port 443, trusts proxies or has a route that answers every name, when Caddy would not issue the certificate from its own local authority, and whenever it cannot read part of the configuration. It cannot see address translation in front of Caddy: where a router, a Docker bridge or another proxy makes outside clients arrive from a private address, that rule lets them in. The route form offers NGINX Proxy Manager only; a Caddy route is previewed and proposed through `POST /api/actions` or Hub AI and approved like any other.
- A target device whose recorded admin address is on its own private IP, or a service with a recorded HTTP address on its device.

The preview uses saved inventory plus read-only provider checks, and it shows any matching or conflicting entries before a plan exists. When you approve, Ancharr checks again. If anything changed, it stops without changing anything and asks for a new preview. Each approval makes one attempt that only creates entries, which means one DNS A record and, if selected, one proxy host. It never overwrites or deletes existing entries and never retries.

Ancharr reports success only when re-reading each selected provider confirms the change, and it records only that confirmed result in the knowledge base. Success does not mean a health check passed or the route is reachable from elsewhere. If the result cannot be confirmed, the outcome is shown as unknown, with the exact record or proxy host to inspect manually. A matching entry found later does not prove this attempt created it, so remove only entries you confirm it created.

Only signed-in admins can approve routes in the app. Hub AI can preview and propose one for an admin's approval; MCP agents cannot do either. Route setup does not probe devices, change Tailscale tags (see below), open ports or firewall rules, or control downloads. It has been verified with synthetic test cases only, and real Technitium, NGINX Proxy Manager and Caddy servers are untested.

### Tag a NAS node in Tailscale (optional, off by default)

Tagging is off unless the server sets `ANCHARR_TAILSCALE_TAGGING=true` (`compose.yaml` defaults it to `false`), `ANCHARR_MASTER_KEY` is set, and `ANCHARR_TAILSCALE_TAG_TOKEN` contains a dedicated write key. The saved Tailscale connection remains read-only; the separate server key is used only for the approved `tag:nas` write. It is independent of route setup. When enabled, a signed-in admin can pick one saved Tailscale connection, one recorded NAS host (role NAS or Storage) and one node listed in that connection's latest **Check**. Ancharr never matches nodes by hostname or IP and never enrolls new devices.

The preview reads that one device with `GET https://api.tailscale.com/api/v2/device/<nodeId>`. Only an authorized, unexpired, non-ephemeral device that belongs to a user, is a member of the tailnet (not shared in) and has no tags can be tagged. Existing tags are never replaced. The admin then acknowledges that the device's user identity will be replaced by `tag:nas` (tag owners then own it; tags can be changed but not simply cleared, and only re-authenticating the device as a user restores user ownership), types the device name and approves the plan as a separate step. Approval checks again, then sends exactly one `POST /api/v2/device/<nodeId>/tags` with `{"tags":["tag:nas"]}` and reads the device back. The dedicated `ANCHARR_TAILSCALE_TAG_TOKEN` must be allowed to set `tag:nas`, so `tag:nas` must exist in your policy's `tagOwners`; it must differ from the saved read-only connection key.

Success is reported only when the read-back shows the same device with only `tag:nas`. A refused change that leaves the device untagged is reported as failed. Anything else is reported as unknown, with steps to check the **Machines** page. Ancharr never retries. While one approval for a device is running, or if another was approved after this one re-read the device, the approval stops as stale. If Ancharr stops mid-attempt (for example a restart), that attempt stays unknown; check the **Machines** page, and after two minutes a fresh preview can try again. Tailscale has no conditional write, so do not edit the device elsewhere while you approve. Ancharr cannot tell whether a tag it reads back came from its own request or from another edit. Ancharr makes no ACL, route, DNS, key or other device change. Hub AI can preview and propose tagging, but only a signed-in admin can approve it, and must type the device name to do so. MCP agents and machine keys can neither see nor propose it. This has been verified with synthetic test cases only, against no real tailnet.

### Read NAS health from a local export

Ancharr does not sign in directly to Synology or UGREEN NAS devices. It reads a local export that you run and secure. The repository includes an early read-only Ancharr Agent (see [agent/README.md](agent/README.md)), but it does not yet cover these devices by itself. An admin adds a **Synology NAS** or **UGREEN NAS** connection that points at the exporter. When the admin selects **Check**, Ancharr sends one `GET <address>/ancharr-nas-export.json` (with an optional `Authorization: Bearer <token>`) to a private RFC 1918 address and nothing else.

- **Synology:** copy values unchanged from SNMP, as defined in Synology's *DiskStation MIB Guide*: `diskName`, `diskModel`, `diskStatus`, `diskHealthStatus` (DSM 7.1 and later), `diskTemperature`, `raidName`, `raidStatus`, `raidFreeSize` and `raidTotalSize`. Key rows by name, not by SNMP index. An optional `system` object with `cpuUtilization`, `memUtilization` (both in percent) and `temperature` (°C), from the *System MIB*, puts these on the page of the device.
- **UGREEN:** copy `data.volumes` from the UGOS Pro Local Open API (`GET /v1/storage/volumes`). Only a native UGOS app with the `STORAGE.GET_VOLUME` permission can call it, over the NAS's Unix socket. It reports volume usage only, so Ancharr shows no drive or pool health for UGREEN.

Neither vendor interface reports backup times. For both connection types, a version 1 export can include an optional `backups` list that your exporter fills in. Each row is `{name, lastSuccessAt, lastAttemptAt?}`:

- `name`: 1 to 120 characters, different for each backup. Of two rows with the same name only the first counts.
- `lastSuccessAt`: when the backup last succeeded, as an ISO 8601 date and time with a time zone (`Z` or an offset). A missing, malformed or future date is read as not known.
- `lastAttemptAt` (optional): when the backup was last tried, in the same format.

There is no `ok` field; if you send one, it is ignored. Ancharr reads at most 200 entries and ignores the rest. Only version 1 supports `backups`: a version 2 export that contains it fails the check.

The Ancharr Agent is a Rust core that collects generic Linux sysfs and ZFS data and serves it on loopback only. It does not read Synology MIB or UGOS volume data, it is not packaged for any NAS yet, and it has been tested with synthetic data only. A real NAS still needs a vendor-specific collector and a separate HTTPS bridge before the hub can reach it, and neither is included.

The reader accepts the agent's `ancharr.nas-export.v2` format for the same two connection types. Its `agent.platform` must be `synology-dsm` for a Synology connection or `ugreen-ugos` for a UGREEN connection, or the check fails. Ancharr shows each item's `state` as exported and lists a collector that reported `ok: false` as **Not collected**. Version 1 exports work as before.

Synthetic example (Synology):

```json
{
  "format": "ancharr.nas-export.v1",
  "source": "synology-snmp",
  "generatedAt": "2026-01-10T11:58:00.000Z",
  "disks": [
    { "diskName": "Drive 1", "diskModel": "Example HDD", "diskStatus": 1, "diskHealthStatus": 1, "diskTemperature": 34 }
  ],
  "raids": [
    { "raidName": "Storage Pool 1", "raidStatus": 1, "raidFreeSize": 250000000000, "raidTotalSize": 1000000000000 }
  ],
  "backups": [
    { "name": "Nightly backup", "lastSuccessAt": "2026-01-09T23:00:00Z", "lastAttemptAt": "2026-01-10T11:00:00Z" }
  ]
}
```

Synthetic example (UGREEN):

```json
{
  "format": "ancharr.nas-export.v1",
  "source": "ugreen-openapi",
  "generatedAt": "2026-01-10T11:59:00.000Z",
  "volumes": [
    { "name": "volume1", "label": "Storage 1", "total_bytes": 4000787030016, "used_bytes": 1000196757504, "available_bytes": 3000590272512, "usage_percent": 25 }
  ]
}
```

Limitations:

- Ancharr does not install or configure an exporter. You must provide and secure your own.
- The Ancharr Agent in `agent/` is early work. It listens on loopback only and collects generic Linux sysfs and ZFS data only. It has not been run on DSM or UGOS, and it does not produce Synology MIB or UGOS volume data. To be read from another machine, it needs a separate HTTPS bridge that you provide. There is no package or app for any NAS.
- Readings show only what the export contains. Unknown status codes are shown as unknown.
- Every reading shows its export time, and an export more than 15 minutes old is marked **Stale export**.
- A failed or malformed export shows the connection as **Last check failed**, with no readings.

## Develop and extend Ancharr

Ancharr uses React and TypeScript with [TanStack Start](https://tanstack.com/start/latest/docs/framework/react/overview) file routing in `src/routes`, Vite, Tailwind, pnpm, Better Auth, and Drizzle SQLite. The Nitro adapter builds a self-hosted Node server at `.output/server/index.mjs`. The `better-sqlite3` driver runs on Node.

Use the existing scripts for development and lint checks.

```bash
pnpm dev
pnpm check
```

In a maintainer checkout, run focused tests and build checks through CLEO.

```bash
cleo run --wait --class test -- pnpm exec vitest run src/components/hub-ai-message.test.tsx
cleo run --wait --class build -- pnpm exec tsc --noEmit
cleo run --wait --class build -- pnpm build
```

In a clean checkout, run the equivalent commands directly.

```bash
pnpm exec vitest run src/components/hub-ai-message.test.tsx
pnpm typecheck
pnpm build
```

Keep `tanstackStart()` before `viteReact()` in `vite.config.ts`, and generate `src/routeTree.gen.ts` through Vite.

### Configure the environment and dependency hooks

Copy `.env.example` to `.env.local` and keep real values out of Git. `BETTER_AUTH_URL` must be the exact sign-in origin. `DATABASE_URL` and `ANCHARR_KB_DIR` default to `./data/ancharr.db` and `./kb/local`, and the live knowledge base is always `akb-primary.db` beside the database. Set a persistent `BETTER_AUTH_SECRET` for deployed environments. `ANCHARR_MASTER_KEY` is required only for saving encrypted provider credentials. Local Ollama doesn't require a provider API key.

Keep the tracked `.npmrc` and `pnpm-workspace.yaml`. The `allowBuilds` list permits lifecycle scripts for `esbuild`, `lightningcss`, `better-sqlite3`, `@google/genai`, and `protobufjs`. Review a package's script and source before adding another entry, and keep the approval in tracked configuration.

### Choose TanStack tools by function

- **Server and routing:** Start and Router provide SSR, file routes, server functions, and API routes. Authorize every private read at its data boundary.
- **Server state:** [Query](https://tanstack.com/query/latest/docs/framework/react/overview) loads the private workspace in the browser from `/api/kb?format=workspace`. Keys include the account ID, and requests are aborted and caches evicted on sign-out or account changes. Keep private archives in browser-only Query caches and authorize each API read.
- **Inventory:** [Table](https://tanstack.com/table/latest/docs/framework/react/overview) owns filtering and sorting, Virtual mounts visible rows, and Pacer debounces the filter value. DB filters the device list by kind and applies a change at once, with rollback when the server refuses. Query remains the data owner.
- **Input and navigation:** Form owns Add Device drafts and validation. Hotkeys owns workspace shortcuts and preserves local form keyboard behavior.
- **AI content:** AI streams chat. Markdown renders assistant text with raw HTML and images disabled. Highlight lazy-loads code tokens after a fence completes.
- **Visualization:** Charts renders Network service counts with an exact HTML table fallback.
- **Runtime and client state:** Store owns each Workspace's desktop rail preference and restores it from local storage before the first paint. It also provides internal state for AI, Table, and Pacer.
- **Development tooling:** Devtools run only in development; `pnpm check:client-bundle` asserts their exclusion from real production browser output, including compressed assets. CLI inspects catalogs and documentation, Intent discovers package-provided skills, and Oracles checks page navigation in tests. These three are developer tools, not app runtime libraries.

See the [TanStack CLI documentation](https://tanstack.com/cli/latest/docs/overview), [Intent documentation](https://tanstack.com/intent/latest/docs/overview), and [Nitro v3 documentation](https://v3.nitro.build/) for current workflows. Installed package types are the final API authority, especially for v0 libraries.

### Inspect catalogs and docs as JSON

The TanStack CLI is a pinned development dependency, so `pnpm install` brings it along. The app and its image do not use it. It still pulls versions of [Zod](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and [diff](https://github.com/advisories/GHSA-73rr-hh4g-fpgx) with known advisories. Run it only with trusted inputs, in a checkout without credentials. CLI `0.73.7`, the current upstream release, still allows the locked Zod `3.25.76` and diff `7.0.0`; compatible remediation requires upstream ranges admitting Zod `4.6.6` or later and diff `8.0.3` or later. Do not hide these findings with a package override.

```bash
pnpm exec tanstack libraries --json
pnpm exec tanstack ecosystem --json
pnpm exec tanstack create --list-add-ons --framework react --json
pnpm exec tanstack create --addon-details drizzle --json
pnpm exec tanstack search-docs "server functions" --library start --framework react --limit 5 --json
pnpm exec tanstack doc start framework/react/guide/server-functions --json
```

CLI `0.73.6` still reports a partner-schema mismatch for `ecosystem --json`. Use the verified [official partners API](https://tanstack.com/api/data/partners) when that occurs.

```bash
curl -fsSL https://tanstack.com/api/data/partners
```

Start add-on work in a clean checkout, then run `pnpm exec tanstack add <add-on>`. Keep `.cta.json` tracked with React, `file-router`, Vite, pnpm, Tailwind, SQLite options, and `includeExamples: false`. Preserve existing `chosenAddOns`, and select only one exclusive auth, ORM, deployment, or linter add-on.

The CLI installs dependencies, updates the lockfile, runs Intent setup, and can regenerate files for existing add-ons. Review the complete diff, lifecycle hooks, environment templates, and `.cta.json` before accepting it. Keep Start enabled because router-only mode omits server integrations and deployment. Check generated examples against installed library majors.

### Evaluate library fit before adding dependencies

- **TanStack Redact:** The [current Start integration](https://tanstack.com/redact/latest/docs/start) supports the app's hydration, portals, Suspense, transitions, deferred values, and external stores. Redact remains absent until its production build and responsive first-owner journey pass. Its synchronous rendering does not provide time slicing or interruptible renders; verify direct loads, navigation, and forms before adoption.
- **TanStack Config:** It supports library publishing and maintenance. Ancharr's application tooling already covers these needs.

---

## Project Tracking (CLEO)

Maintainers track Ancharr with **CLEO**. The `.cleo/` metadata exists only in a maintainer checkout and is left out of source archives:

- `T001` — Saga: Ancharr: AI-Native Homelab & Media Command Hub
  - `T002` — Epic 1: Living Homelab Knowledge Base, Authenticated MCP & BYOK AI Core (`T005`, `T006`)
  - `T003` — Epic 2: Pluggable Homelab Adapters & 1-Click Device Onboarding (`T007`, `T008`, `T009`)
  - `T004` — Epic 3: Mockup-Driven Mobile-First PWA, Web Push & Docker Release (`T010`, `T011`)

In a maintainer checkout, run `cleo briefing` or `cleo list --parent T001 --output table --limit 0` to see live progress, and `cleo docs list` for the architecture documents. A source archive or release checkout has no CLEO data and needs none to build or run Ancharr.

---

## UI Mockups

The 51 mobile and desktop reference screens and their design tokens are kept in the maintainers' `mockups/` handoff. They are left out of source archives because they include sample infrastructure details. The shipped brand assets are in `public/`.

---

## License and contributions

The [public source repository](https://github.com/kryptobaseddev/ancharr) contains the application, agent and packaging. The sign-in and account screens link to the source tag for the running release.

From version 0.7.0, Ancharr is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may read the code, run Ancharr at home, change it and contribute. Commercial use is not permitted. Versions up to 0.6.0 were released under AGPL-3.0-only and keep that license.

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, verification and private security reporting.

Third-party materials remain under their own licenses. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), including the bundled Inter font's SIL Open Font License.
