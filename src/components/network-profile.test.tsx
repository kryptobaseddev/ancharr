import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NetworkProfileSetup as LazyNetworkProfileSetup } from "./network-profile";
import { NetworkProfileSetup } from "./network-profile-form";

it("renders a labelled zone field, an optional ingress field and no applied change", () => {
	const html = renderToStaticMarkup(
		<NetworkProfileSetup onSaved={async () => {}} onUnauthorized={() => {}} />,
	);
	expect(html).toContain('for="network-zone"');
	expect(html).toContain('id="network-zone"');
	expect(html).toContain('for="network-ingress"');
	expect(html).toContain("Private ingress (optional)");
	expect(html).toContain("leaves DNS, proxies and devices unchanged");
	expect(html).toContain("Review network profile");
	expect(html).not.toContain("Approve and save");
});

it("offers an ingress later without letting an admin edit the recorded zone", () => {
	const html = renderToStaticMarkup(
		<NetworkProfileSetup
			recordedZone="home.arpa"
			onSaved={async () => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(html).not.toContain('id="network-zone"');
	expect(html).toContain('id="network-ingress"');
	expect(html).not.toContain("Private ingress (optional)");
});

it("shows a loading state while the network form and schemas load", () => {
	const html = renderToStaticMarkup(
		<LazyNetworkProfileSetup
			onSaved={async () => {}}
			onUnauthorized={() => {}}
		/>,
	);
	expect(html).toContain("Loading network profile…");
	expect(html).toContain('aria-busy="true"');
});
