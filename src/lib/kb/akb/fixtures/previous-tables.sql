-- The knowledge tables of release 0.3.1, as src/db/index.ts created them.
  CREATE TABLE IF NOT EXISTS providers (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    driver TEXT NOT NULL,
    name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_networks (
    id TEXT PRIMARY KEY DEFAULT 'primary',
    owner TEXT NOT NULL DEFAULT '',
    domain TEXT NOT NULL DEFAULT '',
    subnet TEXT NOT NULL DEFAULT '',
    gateway_ip TEXT NOT NULL DEFAULT '',
    gateway_device TEXT DEFAULT '',
    dhcp_pool TEXT DEFAULT '',
    primary_dns TEXT DEFAULT '',
    secondary_dns TEXT DEFAULT '',
    dns_provider TEXT DEFAULT '',
    wildcard_target TEXT DEFAULT '',
    ssl_summary TEXT DEFAULT '',
    port_forwards_json TEXT NOT NULL DEFAULT '[]',
    tailscale_json TEXT NOT NULL DEFAULT '{}',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS hosts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    ip TEXT NOT NULL,
    alias_ips_json TEXT NOT NULL DEFAULT '[]',
    mac TEXT,
    os TEXT,
    admin_url TEXT,
    ssh_command TEXT,
    status TEXT NOT NULL DEFAULT 'online',
    status_note TEXT DEFAULT '',
    hardware_json TEXT NOT NULL DEFAULT '{}',
    probe_json TEXT NOT NULL DEFAULT '{}',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_volumes (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    raid TEXT NOT NULL DEFAULT '',
    filesystem TEXT DEFAULT '',
    capacity TEXT DEFAULT '',
    state TEXT NOT NULL DEFAULT 'healthy',
    note TEXT DEFAULT '',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_drives (
    id TEXT PRIMARY KEY,
    host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
    bay TEXT NOT NULL,
    dev TEXT DEFAULT '',
    model TEXT DEFAULT '',
    size TEXT DEFAULT '',
    serial TEXT DEFAULT '',
    pool TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'healthy',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS services (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
    ip TEXT NOT NULL,
    port INTEGER NOT NULL,
    domain TEXT,
    url TEXT NOT NULL,
    container_name TEXT,
    probe_json TEXT NOT NULL DEFAULT '{}',
    description TEXT DEFAULT '',
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_links (
    id TEXT PRIMARY KEY,
    from_host_id TEXT NOT NULL,
    to_host_id TEXT NOT NULL,
    label TEXT NOT NULL,
    link_type TEXT NOT NULL DEFAULT 'network',
    updated_at INTEGER DEFAULT (unixepoch())
  );

  CREATE TABLE IF NOT EXISTS kb_facts (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'seed',
    confidence TEXT NOT NULL DEFAULT 'verified',
    host_id TEXT REFERENCES hosts(id) ON DELETE SET NULL,
    service_id TEXT REFERENCES services(id) ON DELETE SET NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    updated_at INTEGER DEFAULT (unixepoch())
  );
