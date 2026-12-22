import { z } from "zod";

export const zonePattern =
	/^(?=.{1,190}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Canonical dotted IPv4 inside 10/8, 172.16/12 or 192.168/16. */
export function isPrivateIpv4(value: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
	if (!match) return false;
	const [a, b, c, d] = match.slice(1).map(Number);
	if (
		[a, b, c, d].some((n) => n > 255) ||
		match.slice(1).some((part) => part.length > 1 && part.startsWith("0"))
	)
		return false;
	return (
		a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
	);
}

/** The first-run network profile: a private DNS zone and an optional private ingress address. */
export const networkProfileSchema = z.strictObject({
	zone: z
		.string()
		.trim()
		.toLowerCase()
		.regex(
			zonePattern,
			"Use a private DNS zone with at least two labels, such as home.arpa.",
		)
		.describe("Private DNS zone, for example home.arpa"),
	ingress: z
		.string()
		.trim()
		.refine(isPrivateIpv4, "Use a private IPv4 address, such as 192.168.1.10.")
		.describe(
			"Optional private IPv4 of the reverse proxy that serves this zone",
		)
		.optional(),
});
export type NetworkProfile = z.output<typeof networkProfileSchema>;
