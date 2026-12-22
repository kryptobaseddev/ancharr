import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { NotificationCenter } from "#/components/notifications";
import { PushSettings } from "#/components/push-settings";

const onClose = () => undefined;

it("shows private snapshot warnings, supported events, and real push controls", () => {
	const html = renderToStaticMarkup(
		<NotificationCenter
			warnings={[
				{ id: "synthetic-nas", name: "Synthetic NAS" },
				{ id: "synthetic-gateway", name: "Synthetic gateway" },
			]}
			onClose={onClose}
		/>,
	);

	expect(html).toContain("Recorded device warnings");
	expect(html).toContain('aria-label="Recorded warnings"');
	expect(html).toContain("Synthetic NAS");
	expect(html).toContain("Synthetic gateway");
	expect(html).toContain("Service status changes");
	expect(html).toContain("Media requests and downloads");
	expect(html).toContain("Action approvals and completion");
	expect(html).toContain("Enable notifications");
	expect(html).toContain("Keep in-app alerts only");
	expect(html).not.toContain("Turn off notifications");
	expect(html).not.toContain("After 2 min");
	expect(html).not.toContain("Above 85%");
	expect(html).not.toContain("14 days before");
	expect(html).not.toContain("Test alert delivered");
	expect(html).not.toContain("North Shore");
});

it("renders an empty warning state without sample activity", () => {
	const html = renderToStaticMarkup(
		<NotificationCenter warnings={[]} onClose={onClose} />,
	);

	expect(html).toContain("No recorded device warnings");
	expect(html).not.toContain('aria-label="Recorded warnings"');
	expect(html).toContain("Keep in-app alerts only");
});

it("keeps the existing account push settings independent of the center callback", () => {
	const html = renderToStaticMarkup(<PushSettings />);

	expect(html).toContain("Push notifications");
	expect(html).toContain('aria-busy="true"');
	expect(html).toContain("Enable notifications");
	expect(html).toContain("Using an iPhone or iPad?");
	expect(html).toContain("iOS or iPadOS 16.4 or later");
	expect(html).toContain("Add to Home Screen");
	expect(html).not.toContain("Keep in-app alerts only");
});
