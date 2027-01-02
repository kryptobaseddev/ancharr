import type { Provider, ReadingItem } from "#/lib/adapters/providers";
import { isNasRole } from "#/lib/match-providers";
import type { HubHost } from "./hub-data";

export function tagNasHostEligible(host: HubHost): boolean {
	return host.status !== "planned" && isNasRole(host.role);
}

export function tailscaleTagProviders(providers: Provider[]): Provider[] {
	return providers.filter((provider) => provider.driver === "tailscale");
}

/** Only stable node IDs from the selected connection's latest successful saved check. */
export function tailscaleNodeChoices(provider?: Provider): ReadingItem[] {
	if (!provider?.reading?.ok) return [];
	return provider.reading.items.filter(
		(item) =>
			item.kind === "device" && /^node:[A-Za-z0-9]{1,64}$/.test(item.id),
	);
}
