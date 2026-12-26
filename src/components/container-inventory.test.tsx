import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { Provider } from "#/lib/adapters/providers";
import { ContainerInventory, containerFields } from "./container-inventory";
import { containerInventory } from "./container-inventory-model";

const now = Date.parse("2030-01-02T12:00:00Z");
const providers: Provider[] = [
	{
		id: "dock",
		driver: "docker",
		name: "Media Docker",
		baseUrl: "http://192.0.2.5:2375",
		updatedAt: "2030-01-01T00:00:00Z",
		reading: {
			ok: true,
			checkedAt: "2030-01-02T11:00:00Z",
			detail: "",
			items: [
				{
					id: "container:abc",
					name: "bazarr",
					kind: "container",
					status: "running",
					detail: "Up 2 days",
					labels: {
						state: "running",
						image: "linuxserver/bazarr",
						ports: "6767:6767",
					},
				},
			],
		},
	},
];
const base = {
	sample: false,
	busy: false,
	failed: false,
	notice: "",
	providers,
};
const render = (isAdmin: boolean, link: boolean, sample = false) =>
	renderToStaticMarkup(
		<ContainerInventory
			model={{ ...base, isAdmin, sample }}
			services={[]}
			inspect={() => {}}
			onLink={link ? () => {} : undefined}
			now={now}
		/>,
	);

it("offers Link service to admins only and hides the section in the sample", () => {
	const admin = render(true, true);
	expect(admin).toContain('data-container-link="dock:container:abc"');
	expect(admin).toContain("1 container · 1 running");
	expect(admin).toContain("6767 → 6767");
	expect(render(false, false)).not.toContain("data-container-link");
	expect(render(true, true, true)).toBe("");
});

it("keeps container state and Docker healthcheck apart without claiming app health", () => {
	const [row] = containerInventory(providers, [], now).rows;
	const fields = Object.fromEntries(containerFields(row));
	expect(fields["Container state"]).toBe("Running");
	expect(fields["Docker healthcheck"]).toBe("None reported");
	expect(fields.Application).toBe("Not checked by Docker inventory");
	expect(JSON.stringify(fields)).not.toMatch(/192\.0\.2\.5|verified ·|online/i);
});
