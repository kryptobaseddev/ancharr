import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it } from "vitest";
import { useDeviceFilter } from "./device-filter";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const router = { name: "Edge", role: "Router", ip: "192.0.2.1", aliasIps: [] };
const device = (role: string) => ({
	name: "Media",
	role,
	ip: "192.0.2.42",
	aliasIps: [],
});

function Devices({ hosts }: { hosts: ReturnType<typeof device>[] }) {
	const { filtered, controls } = useDeviceFilter(hosts);
	return (
		<>
			{controls}
			<output>{filtered.map(({ name }) => name).join()}</output>
		</>
	);
}

it("forgets a category and role that no device has any more", () => {
	let tree!: ReactTestRenderer;
	const show = (role: string) => <Devices hosts={[device(role), router]} />;
	act(() => {
		tree = create(show("Computer"));
	});
	const choose = (label: string, value: string) =>
		act(() =>
			tree.root
				.findByProps({ "aria-label": label })
				.props.onChange({ target: { value } }),
		);
	const shown = () => tree.root.findByType("output").children.join();
	choose("Device category", "Network host");
	choose("Device role", "Computer");
	expect(shown()).toBe("Media");
	act(() => tree.update(show("NAS")));
	expect(shown()).toBe("Media,Edge");
	// The old choice does not come back by itself with a device of that kind.
	act(() => tree.update(show("Computer")));
	expect(shown()).toBe("Media,Edge");
	act(() => tree.unmount());
});
