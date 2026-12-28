import { type DnsQuestion, type DnsRecord, dnsTypes } from "./dns-message";
import { isPlainText } from "./identity";
import { decodeEntities, untrusted } from "./text";

/**
 * What a device says it is, when it is asked directly. Pure and browser-safe. Everything a device
 * says is a claim: fixed rules turn it into one of the known kinds and a short product name, and
 * nothing here is ever proof, a confirmation or an instruction.
 */

/** The kinds of device a home has, in the words the owner chooses from. */
export const homeKinds = [
	"Printer",
	"TV",
	"Phone or tablet",
	"Computer",
	"Camera",
	"Speaker",
	"Router or access point",
	"Smart home device",
	"Server",
	"NAS",
] as const;
export type HomeKind = (typeof homeKinds)[number];

export interface SelfDescription {
	kind: HomeKind | null;
	/** Brand and model in the device's own words. */
	product: string | null;
	/** The host name it gives itself. */
	name: string | null;
	/** How it said so. */
	source: "mdns" | "upnp";
}

/** What the newest scan that finished with an address heard from the device there. */
export interface AskedHost {
	ip: string;
	/** When the scan heard it, or when it started. */
	at: string;
	/** Whether that scan asked devices at all; those of older versions did not. */
	asked: boolean;
	/** Null when the device did not say. */
	says: SelfDescription | null;
	/** Its name at the home's name server. */
	dnsName: string | null;
	/** Its hardware address in the host's own device table right after it answered. */
	mac?: string;
}

/** The same in a sentence, or null when it said neither. The product is text from the device. */
export function inItsWords({
	kind,
	product,
}: Pick<SelfDescription, "kind" | "product">): string | null {
	if (!kind) return product && `Says it is “${product}”`;
	const word = /^(?:TV|NAS)$/.test(kind) ? kind : kind.toLowerCase();
	return `Says it is a ${word}${product ? ` (${product})` : ""}`;
}

const plain = (raw: string | undefined): string | null => {
	const { text, truncated } = untrusted(raw, 60);
	return !truncated &&
		// Characters nobody sees, and marks piled up over the lines around them.
		!/\p{Default_Ignorable_Code_Point}|\p{M}{3}/u.test(raw ?? "") &&
		/^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} .,+()/_'’&!-]*[\p{L}\p{N}+)])?$/u.test(
			text,
		) &&
		isPlainText(text)
		? text
		: null;
};

/** "Brother" and "HL-L2350DW series" as "Brother HL-L2350DW", without saying the brand twice. */
function productOf(
	maker: string | undefined,
	model: string | undefined,
): string | null {
	const brand = plain(
		maker?.replace(/,? (?:inc|corp|corporation|ltd|co)\b.*$/i, ""),
	);
	const type = plain(model?.replace(/ series$/i, ""));
	if (!brand || !type) return type ?? brand;
	return type.toLowerCase().includes(brand.toLowerCase().split(" ")[0])
		? type
		: plain(`${brand} ${type}`);
}

// ---- mDNS: what services it offers, and their short descriptions ----

const local = "local";
const enumeration = ["_services", "_dns-sd", "_udp", local];
/** The services the rules below know. Each is asked for by name. */
const serviceTypes = [
	"_ipp._tcp",
	"_ipps._tcp",
	"_printer._tcp",
	"_pdl-datastream._tcp",
	"_googlecast._tcp",
	"_airplay._tcp",
	"_hap._tcp",
	"_hue._tcp",
	"_esphomelib._tcp",
	"_shelly._tcp",
	"_sonos._tcp",
	"_axis-video._tcp",
	"_rtsp._tcp",
	"_qdiscover._tcp",
	"_http._tcp",
	"_workstation._tcp",
	"_ssh._tcp",
	"_home-assistant._tcp",
] as const;
const deviceInfo = "_device-info._tcp";
const maxInstances = 6;

type Txt = Readonly<Record<string, string>>;

/** What was heard from one device. */
export interface Heard {
	/** Each instance of each service: its name, and its description once it is known. */
	services: Map<string, Map<string, Txt | null>>;
	host: string | null;
}

const pointer = (ip: string) => [...ip.split(".").reverse(), "in-addr", "arpa"];

/** Which services it has, and what it calls itself. */
export const firstQuestions = (ip: string): DnsQuestion[] =>
	[
		enumeration,
		pointer(ip),
		...serviceTypes.map((type) => [...type.split("."), local]),
	].map((name) => ({ name, type: dnsTypes.ptr }));

function txt(strings: readonly string[]): Txt {
	const fields: Record<string, string> = Object.create(null);
	for (const entry of strings) {
		const [key, ...rest] = entry.split("=");
		// The first of several counts (RFC 6763, section 6.4).
		fields[key.toLowerCase()] ??= rest.join("=");
	}
	return fields;
}

export function hear(records: readonly DnsRecord[], ip: string): Heard {
	const services: Heard["services"] = new Map();
	let host: string | null = null;
	const of = (type: string) => {
		const known = services.get(type) ?? new Map<string, Txt | null>();
		services.set(type, known);
		return known;
	};
	/** "Office printer._ipp._tcp.local" in its two parts; the first is empty for the service itself. */
	const parts = (name: readonly string[]) =>
		name.at(-1)?.toLowerCase() === local && name.at(-3)?.startsWith("_")
			? {
					instance: name.slice(0, -3).join("."),
					type: name.slice(-3, -1).join(".").toLowerCase(),
				}
			: null;
	for (const { name, type, target, text } of records) {
		const owner = parts(name);
		const leads = target && parts(target);
		const full = name.join(".").toLowerCase();
		if (type === dnsTypes.ptr && full === enumeration.join(".")) {
			if (leads && !leads.instance) of(leads.type);
		} else if (type === dnsTypes.ptr && full === pointer(ip).join(".")) {
			if (target?.length === 2) host = target[0];
		} else if (type === dnsTypes.ptr && leads?.instance) {
			const known = of(leads.type);
			if (known.size < maxInstances && !known.has(leads.instance))
				known.set(leads.instance, null);
		} else if (type === dnsTypes.txt && owner?.instance && text) {
			const known = of(owner.type);
			if (known.size < maxInstances || known.has(owner.instance))
				known.set(owner.instance, txt(text));
		} else if (type === dnsTypes.srv && owner && target?.length === 2)
			host ??= target[0];
	}
	return { services, host };
}

/** What a second message asks for: the services not described yet, and the device's own model. */
export function nextQuestions({ services }: Heard): DnsQuestion[] {
	const questions: DnsQuestion[] = [];
	const names = new Set<string>();
	for (const type of serviceTypes) {
		const known = services.get(type);
		if (known && !known.size)
			questions.push({ name: [...type.split("."), local], type: dnsTypes.ptr });
		for (const [instance, described] of known ?? []) {
			// Longer than a label can be: no name a device may have.
			if (new TextEncoder().encode(instance).length > 63) continue;
			names.add(instance);
			if (!described)
				questions.push({
					name: [instance, ...type.split("."), local],
					type: dnsTypes.txt,
				});
		}
	}
	return [
		...[...names].slice(0, 3).map((instance) => ({
			name: [instance, ...deviceInfo.split("."), local],
			type: dnsTypes.txt,
		})),
		...questions,
	].slice(0, 20);
}

// ---- UPnP: where the description is, and what it says ----

/** Asks for one answer per device, sent to one address instead of the multicast group. */
export const searchMessage = (ip: string): Uint8Array =>
	new TextEncoder().encode(
		`M-SEARCH * HTTP/1.1\r\nHOST: ${ip}:1900\r\nMAN: "ssdp:discover"\r\nST: upnp:rootdevice\r\n\r\n`,
	);

/**
 * Where the description is, only when that is a plain path on this very address. Everything else
 * could be another device, or a link that does something.
 */
export function descriptionAt(
	reply: Uint8Array,
	ip: string,
): { port: number; path: string } | null {
	if (reply.length > 2_048) return null;
	const [status, ...lines] = new TextDecoder().decode(reply).split("\r\n");
	if (!/^HTTP\/1\.[01] 200\b/.test(status)) return null;
	const headers = new Map(
		lines.map((line) => {
			const at = line.indexOf(":");
			return [line.slice(0, at).toLowerCase(), line.slice(at + 1).trim()];
		}),
	);
	if (headers.get("st") !== "upnp:rootdevice") return null;
	const at = /^http:\/\/([\d.]+)(?::(\d{1,5}))?(\/[\w./-]{0,200})$/i.exec(
		headers.get("location") ?? "",
	);
	const port = Number(at?.[2] ?? 80);
	return at &&
		at[1] === ip &&
		port > 0 &&
		port < 65_536 &&
		!at[3].includes("..")
		? { port, path: at[3] }
		: null;
}

const descriptionFields = [
	"deviceType",
	"friendlyName",
	"manufacturer",
	"modelName",
	"modelDescription",
] as const;
export type Description = Partial<
	Record<(typeof descriptionFields)[number], string>
>;

/** The few fields the rules use. No XML parser: a document that defines anything is refused. */
export function readDescription(body: string): Description | null {
	if (/<!(?:DOCTYPE|ENTITY)/i.test(body)) return null;
	const found: Description = {};
	for (const field of descriptionFields) {
		const at = body.indexOf(`<${field}>`);
		const text = /^[^<]{1,300}(?=<\/)/.exec(
			at < 0 ? "" : body.slice(at + field.length + 2, at + field.length + 310),
		);
		if (text) found[field] = decodeEntities(text[0]).trim();
	}
	return found.deviceType ? found : null;
}

// ---- The rules ----

type Claim = Pick<SelfDescription, "kind" | "product" | "source">;

/** Apple's model identifiers, which other makers put there too when they mean "like that". */
function byAppleModel(model: string | undefined): Claim | null {
	const kind: HomeKind | null = /^AppleTV\d/.test(model ?? "")
		? "TV"
		: /^AudioAccessory\d/.test(model ?? "")
			? "Speaker"
			: /^(?:iPhone|iPad|iPod)\d/.test(model ?? "")
				? "Phone or tablet"
				: /^(?:Mac|iMac)[A-Za-z]*\d/.test(model ?? "")
					? "Computer"
					: null;
	const product = {
		TV: "Apple TV",
		Speaker: "Apple HomePod",
		"Phone or tablet": model?.startsWith("iPad")
			? "Apple iPad"
			: "Apple iPhone",
		Computer: "Apple Mac",
	} as Partial<Record<HomeKind, string>>;
	return kind && { kind, product: product[kind] ?? null, source: "mdns" };
}

const nasMaker = /\b(?:synology|qnap|ugreen)\b/i;
/** Synology also makes routers. */
const synologyRouter = /^(?:RT|MR|WRX)\d/i;

const nas = (
	maker: string | undefined,
	model: string | undefined,
	source: Claim["source"],
): Claim | null =>
	nasMaker.test(maker ?? "")
		? {
				kind: synologyRouter.test(model ?? "")
					? "Router or access point"
					: "NAS",
				product: productOf(maker, model),
				source,
			}
		: null;

/** HomeKit's accessory categories. Everything else it has is a smart home device. */
const homeKit: Readonly<Record<string, HomeKind>> = {
	17: "Camera",
	18: "Camera",
	24: "TV",
	25: "Speaker",
	26: "Speaker",
	31: "TV",
	33: "Router or access point",
	34: "Speaker",
	35: "TV",
	36: "TV",
};

function byServices({ services }: Heard): Claim | null {
	const has = (...types: string[]) => types.some((type) => services.has(type));
	const all = (type: string): Txt[] =>
		[...(services.get(type)?.values() ?? [])].filter((one) => one !== null);
	const claim = (
		kind: HomeKind | null,
		product: string | null = null,
	): Claim => ({ kind, product, source: "mdns" });

	const [qnap] = all("_qdiscover._tcp");
	if (has("_qdiscover._tcp"))
		return claim("NAS", productOf("QNAP", qnap?.displaymodel || qnap?.model));
	for (const page of all("_http._tcp")) {
		const found = nas(page.vendor, page.model, "mdns");
		if (found) return found;
	}
	for (const { model } of [...all(deviceInfo), ...all("_airplay._tcp")]) {
		const found = byAppleModel(model);
		if (found) return found;
	}
	if (has("_googlecast._tcp")) {
		const [cast] = all("_googlecast._tcp");
		// What it can put out: a picture, or only sound.
		const can = Number(cast?.ca);
		const kind = can & 1 ? "TV" : can & 4 ? "Speaker" : null;
		return claim(kind, plain(cast?.md) ?? "Google Cast");
	}
	if (has("_hue._tcp"))
		return claim(
			"Smart home device",
			productOf("Philips Hue", all("_hue._tcp")[0]?.modelid),
		);
	if (has("_shelly._tcp"))
		return claim(
			"Smart home device",
			productOf("Shelly", all("_shelly._tcp")[0]?.app),
		);
	if (has("_esphomelib._tcp")) return claim("Smart home device", "ESPHome");
	if (has("_sonos._tcp")) return claim("Speaker", "Sonos");
	if (has("_axis-video._tcp")) return claim("Camera", "Axis");
	// Computers and servers offer printers, cameras and accessories of others. That is not what they are.
	if (has("_home-assistant._tcp", "_workstation._tcp", "_ssh._tcp"))
		return null;
	const printer = [
		"_ipp._tcp",
		"_ipps._tcp",
		"_printer._tcp",
		"_pdl-datastream._tcp",
	];
	if (has(...printer)) {
		const [first = {}] = printer.flatMap(all);
		return claim(
			"Printer",
			plain(first.ty?.replace(/ series$/i, "")) ??
				productOf(first.usb_mfg, first.usb_mdl),
		);
	}
	if (has("_rtsp._tcp")) return claim("Camera");
	const [accessory] = all("_hap._tcp");
	if (accessory)
		return claim(
			Object.hasOwn(homeKit, accessory.ci)
				? homeKit[accessory.ci]
				: "Smart home device",
			plain(accessory.md),
		);
	const [player] = all("_airplay._tcp");
	const product = player && productOf(player.manufacturer, player.model);
	return product ? claim(null, product) : null;
}

function byDescription(one: Description): Claim | null {
	const { deviceType = "", friendlyName = "", manufacturer, modelName } = one;
	const words = `${modelName} ${one.modelDescription} ${friendlyName}`;
	const claim = (kind: HomeKind | null): Claim => ({
		kind,
		product: productOf(manufacturer, modelName),
		source: "upnp",
	});
	const box = nas(manufacturer, modelName, "upnp");
	if (box) return box;
	if (/:(?:InternetGatewayDevice|WLANAccessPointDevice):/i.test(deviceType))
		return claim("Router or access point");
	if (/:Printer:/i.test(deviceType)) return claim("Printer");
	if (/:(?:DigitalSecurityCamera|NetworkCamera):/i.test(deviceType))
		return claim("Camera");
	if (/\bsonos\b/i.test(manufacturer ?? "")) return claim("Speaker");
	if (/\bhue bridge\b/i.test(words)) return claim("Smart home device");
	// A media server is a program on a device and says nothing about the device.
	if (/:MediaServer:/i.test(deviceType)) return null;
	if (/:tvdevice:/i.test(deviceType) || /\b(?:TV|Roku)\b/i.test(words))
		return claim("TV");
	return /:MediaRenderer:/i.test(deviceType) ? claim(null) : null;
}

/** Put together what one device said. Null when it said nothing the rules know. */
export function describe(
	heard: Heard | null,
	descriptions: readonly Description[] = [],
): SelfDescription | null {
	const claims = [
		heard && byServices(heard),
		...descriptions.map(byDescription),
	].filter((claim) => claim !== null);
	const best = claims.find(({ kind }) => kind) ?? claims[0];
	const name = plain(heard?.host ?? undefined);
	if (!best && !name) return null;
	return {
		kind: best?.kind ?? null,
		// Another answer may know the product when the first does not.
		product:
			best?.product ??
			claims.find(
				({ kind, product }) => product && (!kind || kind === best?.kind),
			)?.product ??
			null,
		name,
		source: best?.source ?? "mdns",
	};
}
