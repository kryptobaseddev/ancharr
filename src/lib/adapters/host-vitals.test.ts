import { expect, it, vi } from "vitest";
import { type HostFiles, readOwnHost } from "./host-vitals.server";
import { readInfra } from "./infra.server";

const id = "a".repeat(64);
const linux: Record<string, string> = {
	"/proc/self/mountinfo": `1 2 0:1 /volume1/@docker/containers/${id}/hostname /etc/hostname rw - ext4 /dev/sda rw\n`,
	"/proc/sys/kernel/osrelease": "6.18.15\n",
	"/proc/self/uid_map": "         0          0 4294967295\n",
	"/proc/meminfo":
		"MemTotal:  8000 kB\nMemFree: 1 kB\nMemAvailable:  2000 kB\n",
	"/sys/class/hwmon/hwmon0/name": "nvme\n",
	"/sys/class/hwmon/hwmon0/temp1_input": "70000\n",
	"/sys/class/hwmon/hwmon1/name": "coretemp\n",
	"/sys/class/hwmon/hwmon1/temp1_input": "48000\n",
};
const stats = [
	"cpu 100 0 100 700 100 0 0 0 0 0",
	"cpu 150 0 150 850 150 0 0 0 9 9",
];

function host(changes: Record<string, string | undefined> = {}): HostFiles {
	const files: Record<string, string | undefined> = { ...linux, ...changes };
	const samples = [...stats];
	return {
		read: async (path) => {
			const text =
				path in files
					? files[path]
					: path === "/proc/stat"
						? samples.shift()
						: undefined;
			if (text === undefined) throw new Error("ENOENT");
			return text;
		},
		names: async () => ["hwmon1", "hwmon0"],
	};
}

it("reads the machine under the container, and leaves out what it does not say", async () => {
	expect(await readOwnHost(host(), 0)).toEqual({
		container: id,
		// 100 of 300 busy; the disk's 70 degrees are not the processor's.
		vitals: { cpu: (100 / 300) * 100, memory: 75, temperature: 48 },
	});
	expect(
		await readOwnHost(
			host({
				"/proc/stat": "cpu nonsense",
				"/proc/meminfo": "MemTotal: 8000 kB\n",
				"/sys/class/hwmon/hwmon1/temp1_input": undefined,
			}),
			0,
		),
	).toEqual({ container: id, vitals: {} });
});

it("shows the warmest of two processors", async () => {
	const own = await readOwnHost(
		host({
			"/sys/class/hwmon/hwmon0/name": "coretemp\n",
			"/sys/class/hwmon/hwmon0/temp1_input": "90000\n",
		}),
		0,
	);
	expect(own?.vitals.temperature).toBe(90);
});

it("says nothing outside a Docker container or inside a virtual machine", async () => {
	for (const changes of [
		{ "/proc/self/mountinfo": "1 2 0:1 / / rw - ext4 /dev/sda rw\n" },
		{ "/proc/sys/kernel/osrelease": "6.10.14-linuxkit" },
		{ "/proc/sys/kernel/osrelease": "6.6.87-microsoft-standard-WSL2" },
		{ "/proc/sys/kernel/osrelease": "7.2.12-orbstack-00001-g1" },
		// Docker in an LXC guest: the files are those of the host around it.
		{ "/proc/sys/kernel/osrelease": "6.8.12-4-pve" },
		{ "/proc/self/uid_map": "0 100000 65536\n" },
		{ "/proc/sys/kernel/osrelease": undefined },
	])
		expect(await readOwnHost(host(changes), 0)).toBeUndefined();
});

vi.mock("./host-vitals.server", async (original) => {
	const real = await original<typeof import("./host-vitals.server")>();
	return {
		...real,
		readOwnHost: vi.fn((files?: HostFiles, wait?: number) =>
			real.readOwnHost(files ?? host(), wait ?? 0),
		),
	};
});

it("keeps the values only in the Docker list that holds Ancharr's own container", async () => {
	const read = async (Id: string) => {
		const onVitals = vi.fn();
		const items = await readInfra(
			{ driver: "docker", baseUrl: "http://192.0.2.5:2377" },
			async () => [
				{
					Id,
					Names: ["/ancharr"],
					State: "running",
					Status: "Up 2 minutes",
				},
			],
			undefined,
			onVitals,
		);
		// Never an item: no alert, count, custom check or other page can take it for a device.
		expect(items.map(({ kind }) => kind)).toEqual(["container"]);
		return onVitals.mock.calls;
	};
	expect(await read(id)).toEqual([
		[{ cpu: (100 / 300) * 100, memory: 75, temperature: 48 }],
	]);
	// The same first 12 characters are not the same container.
	expect(await read(`${"a".repeat(63)}b`)).toEqual([]);
});
