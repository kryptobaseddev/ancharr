import type { State } from "@kryptobaseddev/relay-ui/contract";

export type SampleId = "lamps" | "shades" | "thermostat";
export type SampleHome = Record<SampleId, State>;

/** What each scene of the sample sets. The other values stay as they are. */
export function applySampleScene(
	home: SampleHome,
	movieNight: boolean,
): SampleHome {
	return {
		...home,
		lamps: { ...home.lamps, on: true, brightness: movieNight ? 15 : 80 },
		shades: { ...home.shades, value: movieNight ? 0 : 100 },
	};
}

/** Invented devices for the sample, as complete states of three Relay cards. */
export const sampleHome: SampleHome = {
	lamps: { on: true, brightness: 80, color: "#ffbe74" },
	shades: { value: 100, location: "Living room", kind: "Roller" },
	thermostat: { target: 71, current: 70, mode: "Heat", fan: "Auto" },
};

/** The sample's present values in words. */
export function sampleValues({ lamps, shades, thermostat }: SampleHome) {
	return {
		lamps: lamps.on ? `${lamps.brightness}%` : "Off",
		shades:
			shades.value === 0
				? "Closed"
				: shades.value === 100
					? "Open"
					: `${shades.value}% open`,
		thermostat: thermostat.mode === "Off" ? "Off" : `${thermostat.target}°F`,
	};
}
