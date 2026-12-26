/*
This oracle owns the public navigation gate for restricted Hub pages, checked by
canAccessPage(page, access). It owns src/components/hub-navigation.ts#canAccessPage.

```ts
canAccessPage("admin", { sample: false, signedIn: false, isAdmin: false }) // → false
canAccessPage("connections", { sample: false, signedIn: true, isAdmin: true }) // → true
canAccessPage("settings", { sample: false, signedIn: true, isAdmin: false }) // → true
canAccessPage("ai", { sample: true, signedIn: false, isAdmin: false }) // → true
canAccessPage("ai", { sample: false, signedIn: true, isAdmin: false }) // → false
canAccessPage("overview", { sample: false, signedIn: false, isAdmin: false }) // → true
```

The restricted gate must not confuse authentication, administration, and sample
access. A signed-in member can open account settings but cannot open Admin,
Connections, or private Hub AI. Sample Hub AI remains available without sign-in.

For every covered page and role/workspace combination, visibility follows the
T016 permission law assigned on 2026-12-26: restricted pages require their stated
access and ordinary pages stay visible. The independent model evaluates that law
from public access facts; generated histories cover all combinations and
constructed anonymous histories reach restricted and public branches. The driver
observes only the returned boolean. A calibration inverts that observation and
must fail.

This oracle does not establish server authorization, API permissions, or data
isolation. Those require their own server-side proofs.
*/
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
	canAccessPage,
	type DesktopPage,
	type NavAccess,
} from "./hub-navigation";

const coveredPages = [
	"admin",
	"connections",
	"settings",
	"ai",
	"overview",
] as const;
type CoveredPage = (typeof coveredPages)[number];

function expectedAccess(page: CoveredPage, access: NavAccess): boolean {
	if (page === "overview") return true;
	if (page === "settings") return !access.sample && access.signedIn;
	if (page === "ai")
		return access.sample || (access.signedIn && access.isAdmin);
	return !access.sample && access.signedIn && access.isAdmin;
}

oracleProperty({
	id: "restricted-page-access",
	law: {
		statement:
			"For every covered Hub page and role/workspace combination, restricted navigation requires its stated access and ordinary pages remain visible.",
		authority:
			"T016 allocation, 2026-12-26: verify one risky permissions behavior with Oracles.",
		limits:
			"Covers public navigation visibility only, not server authorization or data isolation.",
	},
	owns: ["src/components/hub-navigation.ts#canAccessPage"],
	histories: {
		arbitrary: fc.record({
			page: fc.constantFrom(...coveredPages),
			access: fc.record({
				sample: fc.boolean(),
				signedIn: fc.boolean(),
				isAdmin: fc.boolean(),
			}),
		}),
		runs: 50,
		fixedSeeds: [7, 97],
		states: ["anonymous-restricted", "public-default"],
		constructed: [
			{
				name: "anonymous-restricted",
				enters: ["anonymous-restricted"],
				build: () => ({
					page: "admin",
					access: { sample: false, signedIn: false, isAdmin: false },
				}),
			},
			{
				name: "public-default",
				enters: ["public-default"],
				build: () => ({
					page: "overview",
					access: { sample: false, signedIn: false, isAdmin: false },
				}),
			},
		],
	},
	label: (history) =>
		`${history.page}:${history.access.sample ? "sample" : "private"}:${history.access.signedIn ? "signed-in" : "anonymous"}:${history.access.isAdmin ? "admin" : "member"}`,
	model: (history) => expectedAccess(history.page, history.access),
	reached: (history) => {
		if (history.page === "overview") return ["public-default"];
		return !history.access.sample &&
			!history.access.signedIn &&
			!history.access.isAdmin
			? ["anonymous-restricted"]
			: [];
	},
	driver: (history, observe) => {
		observe(
			"route visibility",
			canAccessPage(history.page as DesktopPage, history.access),
		);
	},
	check: (_history, observations, expected) =>
		differs(
			"route visibility",
			"restricted routes stay role gated",
			observations[0]?.value,
			expected,
		) ?? pass,
	calibrations: [
		{
			name: "inverted-visibility-is-rejected",
			law: "restricted routes stay role gated",
			history: { constructed: "anonymous-restricted" },
			corrupt: (observations) =>
				observations.map((observation) => ({
					...observation,
					value: !observation.value,
				})),
		},
	],
});
