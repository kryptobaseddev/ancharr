import { strictObject, string } from "#/lib/checks";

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

/** Zod-free twin of networkProfileSchema for browser forms: same rules and messages. */
export const networkProfileCheck = strictObject({
	zone: string()
		.trim()
		.toLowerCase()
		.regex(
			zonePattern,
			"Use a private DNS zone with at least two labels, such as home.arpa.",
		),
	ingress: string()
		.trim()
		.refine(isPrivateIpv4, "Use a private IPv4 address, such as 192.168.1.10.")
		.optional(),
});
