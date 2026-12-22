import {
	Activity,
	BookOpen,
	Download,
	FileText,
	Network,
	Search,
	Server,
	Upload,
} from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { driverLabels } from "#/lib/adapters/providers";
import { type KnowledgeArchive, parseKnowledgeArchive } from "#/lib/kb/archive";
import { useCachedProviders } from "./connections";

/** Display private records only in the authenticated workspace. */
export function KnowledgeExplorer({
	archive,
	sample,
	canManage,
	onArchive,
	onUnauthorized,
}: {
	archive: KnowledgeArchive;
	sample: boolean;
	canManage: boolean;
	onArchive: (archive: KnowledgeArchive) => void;
	onUnauthorized: () => void;
}) {
	const [markdown, setMarkdown] = useState("");
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const file = useRef<HTMLInputElement>(null);

	async function request(format: string, upload?: KnowledgeArchive) {
		const response = await fetch(`/api/kb${format}`, {
			method: upload ? "POST" : "GET",
			credentials: "same-origin",
			headers: upload ? { "Content-Type": "application/json" } : undefined,
			body: upload && JSON.stringify({ action: "import", data: upload }),
			redirect: "error",
			cache: "no-store",
		});
		if (!response.ok) throw response;
		return response;
	}

	async function run(
		action: "markdown" | "export" | "import",
		selected?: File,
	) {
		setBusy(true);
		setNotice("");
		try {
			if (action === "markdown") {
				setMarkdown(await (await request("?format=markdown")).text());
				return;
			}
			if (action === "import") {
				if (!selected) return;
				if (selected.size > 4 * 1024 * 1024) {
					setNotice("Choose a JSON export smaller than 4 MiB.");
					return;
				}
				const data = parseKnowledgeArchive(JSON.parse(await selected.text()));
				const counts = `${data.inventory.hosts?.length ?? 0} hosts, ${data.inventory.services?.length ?? 0} services and ${data.facts.length} facts`;
				if (
					!window.confirm(
						`Import ${counts} from ${selected.name}? This updates the network and matching records. Unrelated records are kept.`,
					)
				)
					return;
				await request("", data);
				setMarkdown("");
			}
			const response = await request("?format=export");
			if (action === "export") {
				const link = document.createElement("a");
				link.href = URL.createObjectURL(await response.blob());
				link.download = "ancharr-kb.json";
				link.click();
				setTimeout(() => URL.revokeObjectURL(link.href), 1000);
				return;
			}
			onArchive(parseKnowledgeArchive(await response.json()));
			if (action === "import")
				setNotice("Import complete. The latest records are shown.");
		} catch (error) {
			if (error instanceof Response && error.status === 401) {
				onUnauthorized();
				return;
			}
			if (action === "import")
				setNotice("Import failed. Check the JSON file and server.");
			else
				setNotice(
					"Could not load the knowledge base. Check hub health and try again.",
				);
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="space-y-5" aria-busy={busy}>
			<h1 className="hub-title">Knowledge base</h1>
			<p className="text-sm text-(--ancharr-secondary)">
				{sample
					? "Sample inventory · Example records only"
					: "Your private network inventory, storage notes and runbooks."}
			</p>
			<output className="block text-sm text-primary empty:hidden">
				{busy ? "Working…" : notice}
			</output>
			{!sample && canManage && (
				<div className="flex flex-wrap gap-2">
					<Button
						className="h-11"
						disabled={busy}
						variant="secondary"
						aria-pressed={!!markdown}
						onClick={() => (markdown ? setMarkdown("") : void run("markdown"))}
					>
						<FileText aria-hidden /> {markdown ? "Inventory" : "Markdown"}
					</Button>
					<Button
						className="h-11"
						disabled={busy}
						variant="secondary"
						onClick={() => run("export")}
					>
						<Download aria-hidden /> Export
					</Button>
					<Button
						className="h-11"
						disabled={busy}
						variant="secondary"
						onClick={() => file.current?.click()}
					>
						<Upload aria-hidden /> Import
					</Button>
					<input
						type="file"
						hidden
						ref={file}
						accept="application/json,.json"
						onChange={(event) => {
							const selected = event.target.files?.[0];
							event.target.value = "";
							if (selected) void run("import", selected);
						}}
					/>
				</div>
			)}
			{markdown ? (
				<pre className="rounded-2xl border bg-card p-5 text-sm whitespace-pre-wrap wrap-anywhere">
					{markdown}
				</pre>
			) : (
				<Inventory archive={archive} />
			)}
			{!sample && <LiveReadings />}
		</section>
	);
}

/** Latest saved provider readings: read-only, never written into inventory or facts. */
function LiveReadings() {
	const providers = useCachedProviders();
	if (!providers?.length) return null;
	return (
		<section className="divide-y rounded-2xl border bg-card px-5 wrap-anywhere">
			<h2 className="flex items-center gap-2 py-4 font-semibold">
				<Activity aria-hidden className="size-5 text-primary" /> Live provider
				readings
				<span className="ml-auto text-sm font-normal text-muted-foreground">
					{providers.length}
				</span>
			</h2>
			<p className="py-3 text-sm text-muted-foreground">
				Read-only results of the latest saved checks. They are not added to
				hosts, services or facts.
			</p>
			{providers.map(({ id, name, driver, reading, schedule }) => (
				<div key={id} className="space-y-1 py-3.5 text-sm">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<strong>{name}</strong>
						<span className={reading?.ok ? "hub-status" : "hub-status warn"}>
							{reading
								? reading.ok
									? "Last check succeeded"
									: "Last check failed"
								: "Not checked"}
						</span>
					</div>
					<p className="text-(--ancharr-secondary)">
						{[
							driverLabels[driver],
							reading?.detail,
							reading &&
								(reading.trigger === "scheduled"
									? "Automatic check"
									: "Manual check"),
							schedule ? "Automatic checks on" : "Automatic checks off",
						]
							.filter(Boolean)
							.join(" · ")}
					</p>
					{reading && (
						<time
							className="block text-xs text-muted-foreground"
							dateTime={reading.checkedAt}
						>
							Checked {new Date(reading.checkedAt).toLocaleString()}
						</time>
					)}
				</div>
			))}
		</section>
	);
}

function Inventory({
	archive: { inventory, facts },
}: {
	archive: KnowledgeArchive;
}) {
	const [query, setQuery] = useState("");
	const term = query.trim().toLowerCase();
	const { domain, network } = inventory;
	const groups = [
		{
			name: "Hosts",
			icon: Server,
			items: (inventory.hosts ?? []).map((host) => ({
				id: host.id,
				label: host.name,
				meta: [host.ip, host.status].filter(Boolean).join(" · "),
				details: [
					host.role,
					host.os,
					host.statusNote,
					host.aliasIps?.join(" · "),
					...(inventory.links ?? [])
						.filter((link) => link.from === host.id || link.to === host.id)
						.map((link) => `${link.from} → ${link.to} · ${link.label}`),
					...(host.volumes ?? []).map((v) =>
						[v.name, v.raid, v.capacity, v.state, v.note]
							.filter(Boolean)
							.join(" · "),
					),
					...(host.drives ?? []).map((d) =>
						[d.bay, d.model, d.serial, d.size, d.pool, d.status]
							.filter(Boolean)
							.join(" · "),
					),
				],
			})),
		},
		{
			name: "Services",
			icon: Network,
			items: (inventory.services ?? []).map((service) => ({
				id: service.id,
				label: service.name,
				meta: service.domain ?? `${service.ip}:${service.port}`,
				details: [
					service.category,
					`${service.ip}:${service.port}`,
					service.url,
					service.host,
					service.container,
					service.desc,
				],
			})),
		},
		{
			name: "Facts and runbooks",
			icon: BookOpen,
			items: facts.map((fact) => ({
				id: fact.slug,
				label: fact.title,
				meta: fact.category,
				details: [fact.summary, fact.content, fact.tags?.join(" · ")],
			})),
		},
	];
	return (
		<div className="space-y-4">
			<p className="text-sm text-(--ancharr-secondary) wrap-anywhere">
				{[
					domain,
					network?.subnet,
					network?.dns?.provider,
					network?.dns?.primary,
				]
					.filter(Boolean)
					.join(" · ")}
			</p>
			<div className="relative">
				<Search
					aria-hidden
					className="absolute top-3 left-3 size-5 text-muted-foreground"
				/>
				<Input
					className="h-11 pl-10"
					type="search"
					aria-label="Search inventory"
					placeholder="Search hosts, services and facts"
					value={query}
					onChange={(event) => setQuery(event.target.value)}
				/>
			</div>
			{groups.map(({ name, icon: Icon, items }) => {
				const matches = items.filter((item) =>
					[item.id, item.label, item.meta, ...item.details]
						.join(" ")
						.toLowerCase()
						.includes(term),
				);
				return (
					<section
						key={name}
						className="divide-y rounded-2xl border bg-card px-5 wrap-anywhere"
					>
						<h2 className="flex items-center gap-2 py-4 font-semibold">
							<Icon aria-hidden className="size-5 text-primary" /> {name}
							<span className="ml-auto text-sm font-normal text-muted-foreground">
								{matches.length}
							</span>
						</h2>
						{matches.map((item) => (
							<details key={item.id} className="text-sm">
								<summary className="cursor-pointer py-3.5 marker:text-primary hover:text-primary focus-visible:outline-2">
									{item.label}
									<span className="ml-3 text-(--ancharr-secondary)">
										{item.meta}
									</span>
								</summary>
								<p className="pb-4 leading-6 whitespace-pre-line text-(--ancharr-secondary)">
									{item.details.filter(Boolean).join("\n")}
								</p>
							</details>
						))}
						{!matches.length && (
							<p className="py-4 text-sm text-muted-foreground">
								{query ? "No matches" : "No records yet"}
							</p>
						)}
					</section>
				);
			})}
		</div>
	);
}
