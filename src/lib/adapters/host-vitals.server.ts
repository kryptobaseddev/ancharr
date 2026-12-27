import { readdir, readFile } from "node:fs/promises";
import type { Vitals } from "./providers";

/** A file's text, or a folder's names: the only access this has, and where tests answer. */
export interface HostFiles {
	read: (path: string) => Promise<string>;
	names: (path: string) => Promise<string[]>;
}
const machine: HostFiles = {
	read: (path) => readFile(path, "utf8"),
	names: (path) => readdir(path),
};

const sampleMs = 500;
/** hwmon names of processor sensors; a disk's or a network card's warmth is not the machine's. */
const processorSensors = new Set([
	"coretemp",
	"k10temp",
	"zenpower",
	"cpu_thermal",
]);

/** The first line of proc_stat(5): user nice system idle iowait irq softirq steal. */
async function cpuTimes(files: HostFiles) {
	const [name, ...fields] = (await files.read("/proc/stat"))
		.split("\n", 1)[0]
		.trim()
		.split(/\s+/);
	const times = fields.slice(0, 8).map(Number);
	if (name !== "cpu" || times.length < 5 || times.some(Number.isNaN))
		throw new Error("Unexpected /proc/stat");
	return {
		total: times.reduce((sum, time) => sum + time, 0),
		idle: times[3] + times[4],
	};
}

async function cpuUse(files: HostFiles, waitMs: number) {
	const before = await cpuTimes(files);
	await new Promise((resolve) => setTimeout(resolve, waitMs));
	const after = await cpuTimes(files);
	const total = after.total - before.total;
	const busy = total - (after.idle - before.idle);
	return total > 0 && busy >= 0 && busy <= total
		? (busy / total) * 100
		: undefined;
}

async function memoryUse(files: HostFiles) {
	const text = await files.read("/proc/meminfo");
	const of = (name: string) =>
		Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(text)?.[1]);
	const total = of("MemTotal");
	const available = of("MemAvailable");
	return total > 0 && available >= 0 && available <= total
		? ((total - available) / total) * 100
		: undefined;
}

/** The warmest processor: a machine can have two, and one unreadable sensor hides no other. */
async function processorTemperature(files: HostFiles) {
	const root = "/sys/class/hwmon";
	const names = (await files.names(root)).filter((name) =>
		/^hwmon\d+$/.test(name),
	);
	const found = await Promise.all(
		names.slice(0, 32).map(async (name) => {
			const read = (part: string) =>
				files.read(`${root}/${name}/${part}`).then(
					(text) => text.trim(),
					() => "",
				);
			if (!processorSensors.has(await read("name"))) return [];
			const text = await read("temp1_input");
			const celsius = /^\d+$/.test(text) ? Number(text) / 1000 : 0;
			return celsius > 0 && celsius < 150 ? [celsius] : [];
		}),
	);
	const all = found.flat();
	return all.length ? Math.max(...all) : undefined;
}

/** Kernels of the virtual machines that desktop tools hide, and of Proxmox, whose LXC guests share it. */
const notThisMachine = /linuxkit|microsoft|orbstack|-pve\b/i;

/**
 * The machine this container runs on, from files Linux lets everyone read, and the full ID of
 * the container, which tells in whose Docker list the machine is. Undefined wherever these files
 * describe another machine than the one Docker is on: a desktop tool's virtual machine, or the
 * host around an LXC guest, which numbers its users anew. A privileged guest of a host other
 * than Proxmox looks like a real machine; the page names the machine Ancharr runs on, no more.
 */
export async function readOwnHost(
	files: HostFiles = machine,
	waitMs = sampleMs,
): Promise<{ container: string; vitals: Vitals } | undefined> {
	const [mounts, kernel, users] = await Promise.all(
		[
			"/proc/self/mountinfo",
			"/proc/sys/kernel/osrelease",
			"/proc/self/uid_map",
		].map((path) => files.read(path).catch(() => "")),
	);
	const container = /\/containers\/([0-9a-f]{64})\/hostname /.exec(mounts)?.[1];
	if (!container || !kernel || notThisMachine.test(kernel)) return;
	if (!/^\s*0\s+0\s+4294967295\s*$/.test(users)) return;
	const [cpu, memory, temperature] = await Promise.all(
		[cpuUse(files, waitMs), memoryUse(files), processorTemperature(files)].map(
			(value) => value.catch(() => undefined),
		),
	);
	return { container, vitals: { cpu, memory, temperature } };
}
