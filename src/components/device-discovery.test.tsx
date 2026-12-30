import {
	act,
	create,
	type ReactTestInstance,
	type ReactTestRenderer,
} from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { setOnlineStatusForTests } from "#/lib/offline-status";
import { DeviceDiscovery } from "./device-discovery";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
	vi.unstubAllGlobals();
	setOnlineStatusForTests(undefined);
});

function text(node: ReactTestInstance): string {
	return node.children
		.map((child) => (typeof child === "string" ? child : text(child)))
		.join("");
}

it("shows approved small LANs first, scans only on request and requires review of each result", async () => {
	const cidr = "192.168.4.0/24";
	const ip = "192.168.4.8";
	const request = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({
				approvedRanges: [
					{ kind: "lan", cidr },
					{ kind: "lan", cidr: "10.0.0.0/8" },
					{ kind: "tailscale", cidr: "100.64.0.0/24" },
					{ kind: "lan", cidr: "8.8.8.0/24" },
				],
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				devices: [{ ip, says: { kind: "Printer" } }],
				partial: true,
			}),
		)
		.mockResolvedValueOnce(
			Response.json({
				devices: [{ ip: "192.168.5.9" }],
				partial: false,
			}),
		);
	vi.stubGlobal("fetch", request);
	const onSelect = vi.fn();
	let tree!: ReactTestRenderer;
	act(() => {
		tree = create(
			<DeviceDiscovery
				inventory={{}}
				onUnauthorized={vi.fn()}
				onSelect={onSelect}
			/>,
		);
	});
	try {
		const button = (label: string) =>
			tree.root.find(
				(node) => node.type === "button" && text(node).includes(label),
			);
		expect(request).not.toHaveBeenCalled();
		act(() => setOnlineStatusForTests(false));
		expect(button("Show approved LANs").props.disabled).toBe(true);
		act(() => setOnlineStatusForTests(true));
		await act(async () => button("Show approved LANs").props.onClick());
		expect(request).toHaveBeenCalledExactlyOnceWith(
			"/api/providers",
			expect.objectContaining({ method: "GET" }),
		);
		expect(tree.root.findAllByType("button").map(text)).toEqual([
			`Scan ${cidr}`,
		]);
		await act(async () => button(cidr).props.onClick());
		expect(request).toHaveBeenLastCalledWith(
			"/api/ai/settings?agent",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ op: "discover-devices", cidr }),
			}),
		);
		expect(text(tree.root)).toContain("Partial scan");
		const row = button(ip);
		expect(text(row)).toContain("LAN scan");
		expect(text(row)).toContain("Peripheral");
		expect(text(row)).toContain("Confidence");
		expect(onSelect).not.toHaveBeenCalled();
		act(() => row.props.onClick());
		expect(onSelect).toHaveBeenCalledWith(
			expect.objectContaining({ ip, fresh: true, likelyType: "Printer" }),
		);
		expect(request).toHaveBeenCalledTimes(2);
		await act(async () => button(cidr).props.onClick());
		expect(text(tree.root)).not.toContain("192.168.5.9");
		expect(text(tree.root)).toContain("could not read");
		expect(onSelect).toHaveBeenCalledOnce();
	} finally {
		act(() => tree.unmount());
	}
});
