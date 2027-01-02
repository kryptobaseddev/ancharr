import { isBridgeRole, isNasRole } from "#/lib/match-providers";

/** A display category for saved roles and unconfirmed scan labels. */
export function deviceCategory(role: string) {
	if (isBridgeRole(role)) return "Smart-home bridge";
	if (isNasRole(role)) return "Storage appliance";
	if (
		/\b(network appliance|router|switch|firewall|access point|gateway|dns|proxy)\b/i.test(
			role,
		)
	)
		return "Network appliance";
	if (
		/\b(peripheral|printer|tv|camera|speaker|phone|tablet|smart home device)\b/i.test(
			role,
		)
	)
		return "Peripheral";
	if (
		/\b(host|server|computer|workstation|desktop|laptop|compute|docker)\b/i.test(
			role,
		)
	)
		return "Network host";
	return "Other or unknown";
}
