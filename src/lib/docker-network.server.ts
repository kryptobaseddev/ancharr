import { Resolver } from "node:dns/promises";
import fs from "node:fs";
import { isIPv4 } from "node:net";
import os from "node:os";

const toNumber = (ip: string) =>
	Buffer.from(ip.split(".").map(Number)).readUInt32BE();

const attached = () =>
	Object.entries(os.networkInterfaces()).flatMap(([name, addresses]) =>
		(addresses ?? [])
			.filter(({ family, internal }) => family === "IPv4" && !internal)
			.map(({ address, netmask }) => ({
				name,
				address,
				number: toNumber(address),
				mask: toNumber(netmask),
			})),
	);

/**
 * The network of Ancharr's default route, from Linux's /proc/net/route. It is the only one whose
 * gateway a container can see. Undefined unless there is exactly one, with an ordinary subnet.
 */
function mainNetwork() {
	let table: string;
	try {
		table = fs.readFileSync("/proc/net/route", "utf8");
	} catch {
		return undefined;
	}
	const routes = table
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => {
			const [name, destination, gateway, , , , , mask] = line
				.trim()
				.split(/\s+/);
			const [to, via, bits] = [destination, gateway, mask].map((hex = "") =>
				/^[0-9a-f]{8}$/i.test(hex)
					? Buffer.from(hex, "hex").readUInt32LE()
					: Number.NaN,
			);
			return { name, to, via, bits };
		});
	if (routes.some(({ to, via, bits }) => Number.isNaN(to + via + bits)))
		return undefined;
	const [route, ...more] = routes.filter(({ to }) => to === 0);
	if (!route?.via || route.bits !== 0 || more.length) return undefined;
	const [link, ...others] = routes.filter(
		({ name, to, via }) => name === route.name && to !== 0 && via === 0,
	);
	if (!link || others.length) return undefined;
	const hosts = ~link.bits >>> 0;
	const broadcast = link.to + hosts;
	// Ones, then zeros, and no wider than a /8. A /31 or /32 has no room for the gateway below.
	const ordinary = (hosts & (hosts + 1)) === 0 && hosts <= 0xffffff;
	if (!ordinary || route.via <= link.to || route.via >= broadcast)
		return undefined;
	return {
		name: route.name,
		first: link.to,
		last: broadcast,
		gateways: routes.map(({ via }) => via),
	};
}

/**
 * "main" when this can be one container on Ancharr's main network: never a gateway, Ancharr itself
 * or an address outside. "other" on another network Ancharr is on, whose gateway looks like any
 * container from here. No name and no DNS answer decides this.
 */
export function placeOf(address: string): "main" | "other" | undefined {
	const main = mainNetwork();
	if (!main || !isIPv4(address)) return undefined;
	const own = attached();
	const number = toNumber(address);
	if (own.some((entry) => entry.number === number)) return undefined;
	if (number >= main.first && number <= main.last)
		return number === main.first ||
			number === main.last ||
			main.gateways.includes(number)
			? undefined
			: "main";
	return own.some(
		({ name, number: mine, mask }) =>
			name !== main.name && (mine & mask) === (number & mask),
	)
		? "other"
		: undefined;
}

async function nameOf(address: string): Promise<string | undefined> {
	const resolver = new Resolver({ timeout: 1000, tries: 1 });
	resolver.setServers(["127.0.0.11"]);
	// Not reverse(): that reads /etc/hosts first, where Docker writes a container's own ID.
	const names = await resolver
		.resolvePtr(`${address.split(".").reverse().join(".")}.in-addr.arpa`)
		.catch(() => []);
	return names.length === 1 && names[0]?.includes(".") ? names[0] : undefined;
}

/**
 * The "container.network" at an address on Ancharr's main network. Docker's DNS answers for its own
 * containers before it asks any other server. The name is for the owner to recognise, and to see
 * when another container has the address; it never makes an address eligible.
 */
export async function containerAt(
	address: string,
): Promise<string | undefined> {
	return placeOf(address) === "main" ? nameOf(address) : undefined;
}

/**
 * Whether a container's name ends in Ancharr's own network. With an address of its own on the home
 * network (macvlan, ipvlan), Ancharr's subnet also holds machines that only the home's DNS names.
 */
export async function onOwnNetwork(container: string): Promise<boolean> {
	const main = mainNetwork();
	const own = attached().find(({ name }) => name === main?.name);
	const mine = own && (await nameOf(own.address));
	return mine?.split(".").pop() === container.split(".").pop();
}
