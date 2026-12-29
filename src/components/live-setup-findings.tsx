import { ChevronDown, Server } from "lucide-react";
import { type ReactElement, useEffect, useRef, useState } from "react";
import { Reported } from "./live-setup-cards";
import {
	assessment,
	certainty,
	changeLabel,
	closedFindings,
	eventText,
	evidence,
	findings,
	foundAt,
	foundCounts,
	hostPlace,
	ITS_OWN_NAME,
	type MapRelations,
	mapRelations,
	networkMap,
	openLeads,
	openQuestions,
	plural,
	type RelationText,
	restsOn,
	serviceName,
	servicePlace,
	toldCounts,
	unanswered,
} from "./live-setup-model";
import type { SetupRunView, SetupWork } from "./setup-agent-client";

/** A list whose tail is folded, so a long one does not bury what follows it. */
export function Folded({
	items,
	shown,
	className,
	more = "more",
}: {
	items: ReactElement[];
	shown: number;
	className: string;
	more?: string;
}): ReactElement {
	return (
		<>
			<ul className={className}>{items.slice(0, shown)}</ul>
			{items.length > shown && (
				<details>
					<summary className="flex min-h-11 cursor-pointer items-center text-sm text-primary">
						{items.length - shown} {more}
					</summary>
					<ul className={className}>{items.slice(shown)}</ul>
				</details>
			)}
		</>
	);
}

/** What one place on the map has to do with others, in words: the lines carry no text. */
function Relations({
	items = [],
}: {
	items?: RelationText[];
}): ReactElement | null {
	if (!items.length) return null;
	return (
		<Folded
			className="setup-map-relations"
			shown={3}
			items={items.map(({ key, before, name, after, inferred }) => (
				<li key={key}>
					{before}
					{name && <q>{name}</q>}
					{after}
					{inferred && <span className="hub-caption"> · inferred</span>}
				</li>
			))}
		/>
	);
}

type Box = { left: number; right: number; y: number };

/** A curve from one card edge to another, bent into the space between the cards. */
function curve(a: Box, b: Box): string {
	const bend = 30;
	if (Math.abs(a.left - b.left) < 24)
		return `M${a.right} ${a.y}C${a.right + bend} ${a.y} ${b.right + bend} ${b.y} ${b.right} ${b.y}`;
	const right = b.left > a.left;
	const [from, to] = right ? [a.right, b.left] : [a.left, b.right];
	const reach = Math.max(bend, Math.abs(to - from) / 2) * (right ? 1 : -1);
	return `M${from} ${a.y}C${from + reach} ${a.y} ${to - reach} ${b.y} ${to} ${b.y}`;
}

/** Draws the relations behind the cards, measured again whenever the map changes size. */
function MapLines({ lines }: { lines: MapRelations["lines"] }): ReactElement {
	const svg = useRef<SVGSVGElement>(null);
	const [paths, setPaths] = useState<
		{ key: string; d: string; inferred: boolean }[]
	>([]);
	const wanted = JSON.stringify(lines);
	useEffect(() => {
		const map = svg.current?.parentElement;
		if (!map) return;
		const drawn: MapRelations["lines"] = JSON.parse(wanted);
		const measure = () => {
			const origin = map.getBoundingClientRect();
			const places = new Map<string, Box>();
			for (const element of map.querySelectorAll<HTMLElement>("[data-place]")) {
				const rect = element.getBoundingClientRect();
				// Folded away: there is nothing to draw a line to.
				if (!rect.width) continue;
				places.set(element.dataset.place ?? "", {
					left: rect.left - origin.left,
					right: rect.right - origin.left,
					y: rect.top - origin.top + Math.min(rect.height / 2, 24),
				});
			}
			setPaths(
				drawn.flatMap(({ key, from, to, inferred }) => {
					const a = places.get(from);
					const b = places.get(to);
					return a && b ? [{ key, d: curve(a, b), inferred }] : [];
				}),
			);
		};
		const observer = new ResizeObserver(measure);
		observer.observe(map);
		// Opening a service moves the ones below it without resizing the map.
		for (const host of map.querySelectorAll(".setup-map-host"))
			observer.observe(host);
		// Cards grow into place, so measure once they have settled.
		map.addEventListener("animationend", measure);
		return () => {
			observer.disconnect();
			map.removeEventListener("animationend", measure);
		};
	}, [wanted]);
	return (
		<svg ref={svg} className="setup-map-lines" aria-hidden="true">
			<defs>
				<marker
					id="setup-map-arrow"
					viewBox="0 0 8 8"
					refX="7"
					refY="4"
					markerWidth="7"
					markerHeight="7"
					orient="auto"
				>
					<path d="M0 0 8 4 0 8z" fill="var(--primary)" />
				</marker>
			</defs>
			{paths.map(({ key, d, inferred }) => (
				<path
					key={key}
					d={d}
					markerEnd="url(#setup-map-arrow)"
					strokeDasharray={inferred ? "5 4" : undefined}
				/>
			))}
		</svg>
	);
}

function ServiceRow({
	work,
	all,
	asked,
	relations,
}: {
	work: SetupWork;
	all: readonly SetupWork[];
	asked: boolean;
	relations?: RelationText[];
}): ReactElement {
	const { name, reported } = serviceName(work);
	const { label, why, sure } = certainty(work, asked);
	const rules = evidence(work);
	const { place, through } = foundAt(work, all);
	return (
		<li className="setup-map-service" data-place={servicePlace(work)}>
			<details>
				<summary>
					{/* As wide as its longest word at least; the status moves below when that does not fit. */}
					<span className="max-w-full flex-1 wrap-break-word">
						<span className="block">
							{through ? `${name} at ${place}` : name}
						</span>
						<span className="hub-caption">
							{through ?? `Port ${work.port}`}
						</span>
					</span>
					<span
						className={
							sure ? "hub-status normal-case" : "hub-status normal-case warn"
						}
					>
						{label}
					</span>
					<ChevronDown aria-hidden className="setup-map-caret size-4" />
				</summary>
				<div className="space-y-2 pb-3 text-sm">
					<p>{why}</p>
					{rules.length > 0 && (
						<ul className="list-disc space-y-1 pl-5" aria-label="Evidence">
							{rules.map((rule) => (
								<li key={rule}>{rule}</li>
							))}
						</ul>
					)}
					{reported && <Reported text={reported} />}
				</div>
			</details>
			<Relations items={relations} />
		</li>
	);
}

/** The network drawn as it is found: hub, networks, devices, services. A list to a screen reader. */
export function SetupMap({ view }: { view: SetupRunView }): ReactElement {
	const networks = networkMap(view.work, view.devices);
	const { silent: untold } = toldCounts(view);
	const links = view.changes.filter(
		(change) => change.kind === "link" && change.status === "applied",
	);
	const devices = networks.reduce((sum, item) => sum + item.hosts.length, 0);
	const active = view.run.status === "running";
	const silent = unanswered(view);
	const leads = openLeads(view.work);
	const asked = new Set(openQuestions(view).map(({ workId }) => workId));
	const { services: known, unknown } = foundCounts(view);
	const relations = mapRelations(view);
	const related = relations.at.size > 0;
	return (
		<section className="hub-card space-y-4" aria-labelledby="setup-map">
			<header>
				<h2 id="setup-map" className="hub-heading">
					Your network
				</h2>
				<p className="hub-caption">
					{devices
						? `${plural(devices, "device")} and ${plural(known, "service")} found${unknown ? `, and ${unknown} not identified` : ""}. Open one to see why.`
						: active
							? "Devices appear here as they answer."
							: "No device has answered yet."}
				</p>
				{untold > 0 && !active && (
					<p className="hub-caption">
						{plural(untold, "device")} answered but did not say what{" "}
						{untold === 1 ? "it is" : "they are"}.
					</p>
				)}
				{silent > 0 && (
					<p className="hub-caption">
						{plural(silent, "address", "addresses")} gave no answer. That is not
						proof they are empty: a device may be off or behind a firewall.
					</p>
				)}
				{related && (
					<p className="hub-caption">
						Lines run from what sends to what receives. Dashed and “inferred”
						mean setup worked it out and nobody has confirmed it.
					</p>
				)}
			</header>
			{devices > 0 && (
				<div className={related ? "setup-map related" : "setup-map"}>
					{related && <MapLines lines={relations.lines} />}
					<p className="setup-map-root">
						<img
							src="/brand/ancharr-mark-inverse.svg"
							alt=""
							width="28"
							height="19"
						/>
						Ancharr hub
					</p>
					<ul className="setup-map-networks">
						{networks.map((network) => (
							<li key={network.prefix} className="setup-map-network">
								<h3 className="setup-map-label">
									{network.prefix}.x
									<span className="hub-caption">
										{plural(network.hosts.length, "device")}
									</span>
								</h3>
								<Folded
									className="setup-map-hosts"
									shown={active ? network.hosts.length : 12}
									more="more devices"
									items={network.hosts.map((host) => (
										<li
											key={host.ip}
											className="setup-map-host animate-in fade-in zoom-in-95 duration-300"
										>
											<p
												className="setup-map-ip"
												data-place={hostPlace(host.ip)}
											>
												<Server
													aria-hidden
													className="size-4 shrink-0 text-primary"
												/>
												<span className="min-w-0 wrap-anywhere">
													{!host.called ? (
														host.ip
													) : host.called.from === "owner" ? (
														host.called.name
													) : (
														<q>{host.called.name}</q>
													)}
												</span>
											</p>
											{host.called && (
												<p className="hub-caption px-3 pb-2">
													{host.ip}
													{
														{
															owner: "",
															network:
																" · Name from your network, not confirmed",
															record:
																" · Name from an earlier record, not confirmed",
															itself: ` · ${ITS_OWN_NAME}`,
															device: " · Not confirmed",
														}[host.called.from]
													}
												</p>
											)}
											{host.says && (
												<p className="hub-caption px-3 pb-2 wrap-anywhere">
													{host.says}
												</p>
											)}
											<div className="px-3">
												<Relations
													items={relations.at.get(hostPlace(host.ip))}
												/>
											</div>
											<ul>
												{host.services.map((work) => (
													<ServiceRow
														key={work.id}
														work={work}
														all={view.work}
														asked={asked.has(work.id)}
														relations={relations.at.get(servicePlace(work))}
													/>
												))}
											</ul>
										</li>
									))}
								/>
							</li>
						))}
					</ul>
				</div>
			)}
			{relations.elsewhere.length > 0 && (
				<div>
					<h3 className="font-semibold">Between records not on this map</h3>
					<Relations items={relations.elsewhere} />
				</div>
			)}
			{leads.length > 0 && (
				<div className="space-y-1">
					<h3 className="font-semibold">Mentioned but not checked</h3>
					<p className="hub-caption">
						Your services pointed at these addresses. Setup has not contacted
						them.
					</p>
					<ul className="list-disc space-y-1 pl-5 text-sm">
						{leads.map((lead) => (
							<li key={lead.id}>
								{lead.reason}
								<Reported text={lead.host} source="your network" />
							</li>
						))}
					</ul>
				</div>
			)}
			{links.length > 0 && (
				<div className="space-y-1">
					<h3 className="font-semibold">Links between devices</h3>
					<ul className="list-disc space-y-1 pl-5 text-sm">
						{links.map((change) => (
							<li key={change.id} className="wrap-anywhere">
								<q>{changeLabel(change, view).name}</q>
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}

export function Assessment({
	item,
	view,
}: {
	item: SetupWork;
	view: SetupRunView;
}): ReactElement {
	const { target, conclusion, names } = assessment(item, view);
	const basis = restsOn(item);
	return (
		<li className="wrap-anywhere">
			{target && (
				<>
					{target.quoted ? <q>{target.name}</q> : target.name}
					{target.address && ` (${target.address})`}:{" "}
				</>
			)}
			{conclusion}
			{names.length > 0 && (
				<Reported text={names.join(", ")} source="your network" />
			)}
			{basis.length > 0 && (
				<span className="hub-caption block">Why: {basis.join("; ")}</span>
			)}
		</li>
	);
}

/** What the run concluded about the network as a whole, from code and from the model. */
export function Conclusions({
	view,
}: {
	view: SetupRunView;
}): ReactElement | null {
	const assessments = findings(view).filter(
		(item) => item.detail.keptPrivate !== true,
	);
	const closed = closedFindings(view);
	const notes = view.events.filter((event) => event.data.model === true);
	if (!assessments.length && !closed.length && !notes.length) return null;
	return (
		<section className="hub-card space-y-4" aria-labelledby="setup-conclusions">
			<h2 id="setup-conclusions" className="hub-heading">
				What setup concluded
			</h2>
			{assessments.length > 0 && (
				<Folded
					className="list-disc space-y-1 pl-5 text-sm"
					shown={5}
					items={assessments.map((item) => (
						<Assessment key={item.id} item={item} view={view} />
					))}
				/>
			)}
			{closed.length > 0 && (
				<details>
					<summary className="-my-1.5 cursor-pointer py-3 text-sm text-primary">
						No longer true ({closed.length})
					</summary>
					<ul className="list-disc space-y-1 pl-5 text-sm">
						{closed.map((item) => (
							<Assessment key={item.id} item={item} view={view} />
						))}
					</ul>
				</details>
			)}
			{notes.length > 0 && (
				<div className="space-y-2">
					<h3 className="font-semibold">Notes from your AI model</h3>
					<p className="hub-caption">
						Written by the model from what your devices report. Check them
						before relying on them.
					</p>
					<ul className="space-y-2 text-sm">
						{notes.map((event) => (
							<li key={event.seq} className="setup-card wrap-anywhere">
								{event.text.replace(/^Agent:\s*/, "")}
							</li>
						))}
					</ul>
				</div>
			)}
		</section>
	);
}

const LOG_SHOWN = 60;

export function Activity({ view }: { view: SetupRunView }): ReactElement {
	const events = view.events.filter(
		(event) => event.type !== "tool" && event.data.model !== true,
	);
	const shown = events.slice(-LOG_SHOWN).reverse();
	return (
		<details className="hub-card">
			<summary className="-my-2.5 min-h-11 cursor-pointer py-2.5 font-semibold">
				Activity ({events.length})
			</summary>
			{shown.length ? (
				<ol className="mt-3 space-y-2 text-sm">
					{shown.map((event) => (
						<li key={event.seq} className="wrap-anywhere">
							<time className="hub-caption mr-2" dateTime={event.at}>
								{new Date(event.at).toLocaleTimeString()}
							</time>
							{eventText(view, event)}
						</li>
					))}
				</ol>
			) : (
				<p className="hub-caption mt-3">Nothing has happened yet.</p>
			)}
			{events.length > shown.length && (
				<p className="hub-caption mt-3">Showing the latest {LOG_SHOWN}.</p>
			)}
		</details>
	);
}
