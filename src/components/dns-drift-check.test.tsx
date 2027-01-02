import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { DnsDriftResult } from "#/lib/dns-drift";
import { DnsDriftCheck } from "./dns-drift-check";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let renderer: ReactTestRenderer | undefined;
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

const result: DnsDriftResult = {
	state: "match",
	hostname: "home.example.invalid",
	observationSource: "https://updater.example.invalid/public-address",
	updater: "Synthetic router updater",
	observedAddress: "1.1.1.1",
	observedAt: "2030-01-01T23:59:00.000Z",
	dnsAddresses: ["1.1.1.1"],
	dnsCheckedAt: "2030-01-02T00:00:00.000Z",
};

it("describes the manual read-only check without rendering a result", () => {
	const html = renderToStaticMarkup(
		<DnsDriftCheck onUnauthorized={() => {}} />,
	);
	expect(html).toContain("Dynamic DNS drift");
	expect(html).toContain("Manual and informational only");
	expect(html).toContain("Check DNS drift");
	expect(html).toContain("credential-free public HTTP(S) URL");
	expect(html).not.toContain("data-dns-drift");
});

it("explains a refusal by its cause, and clears a field's error when it is corrected", async () => {
	let status = 429;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof fetch>(async () => new Response("{}", { status })),
	);
	const focus = vi.fn();
	class FakeElement {
		focus = focus;
	}
	vi.stubGlobal("HTMLElement", FakeElement);
	await act(async () => {
		renderer = create(<DnsDriftCheck onUnauthorized={() => {}} />);
	});
	const namedItem = vi.fn(() => new FakeElement());
	const submit = () =>
		act(async () => {
			renderer?.root.findByType("form").props.onSubmit({
				preventDefault: () => {},
				currentTarget: { elements: { namedItem } },
			});
		});
	const fill = (id: string, value: string) =>
		act(async () => {
			renderer?.root
				.findByProps({ id })
				.props.onChange({ currentTarget: { value } });
		});
	const html = () => JSON.stringify(renderer?.toJSON());
	await submit();
	expect(namedItem).toHaveBeenCalledWith("hostname");
	expect(focus).toHaveBeenCalledOnce();
	expect(html()).toContain("Enter a full hostname");
	await fill("dns-drift-hostname", result.hostname);
	expect(html()).not.toContain("Enter a full hostname");
	await fill("dns-drift-source", result.observationSource);
	await fill("dns-drift-updater", result.updater);
	await submit();
	expect(html()).toContain("Wait a minute");
	status = 403;
	await submit();
	expect(html()).toContain("Only an administrator");
});

it("checks only on submit and renders source, address and both timestamps", async () => {
	const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ result }));
	vi.stubGlobal("fetch", fetchImpl);
	await act(async () => {
		renderer = create(<DnsDriftCheck onUnauthorized={() => {}} />);
	});
	expect(fetchImpl).not.toHaveBeenCalled();

	const values = {
		"dns-drift-hostname": result.hostname,
		"dns-drift-source": result.observationSource,
		"dns-drift-updater": result.updater,
	};
	for (const [id, value] of Object.entries(values)) {
		await act(async () => {
			renderer?.root.findByProps({ id }).props.onChange({
				currentTarget: { value },
			});
		});
	}
	await act(async () => {
		renderer?.root.findByType("form").props.onSubmit({
			preventDefault: () => {},
		});
	});

	expect(fetchImpl).toHaveBeenCalledOnce();
	const [path, init] = fetchImpl.mock.calls[0] ?? [];
	expect(path).toBe("/api/dns-drift");
	expect(JSON.parse(String(init?.body))).toEqual({
		hostname: result.hostname,
		source: result.observationSource,
		updater: result.updater,
	});
	const html = JSON.stringify(renderer?.toJSON());
	expect(html).toContain('"data-dns-drift":"match"');
	expect(html).toContain(result.observationSource);
	expect(html).toContain(result.observedAddress);
	expect(html).toContain(result.observedAt);
	expect(html).toContain(result.dnsCheckedAt);
});
