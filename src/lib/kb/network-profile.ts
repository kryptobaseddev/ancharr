import { z } from "zod";
import { isPrivateIpv4, zonePattern } from "./network-address";

export { isPrivateIpv4, zonePattern };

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
