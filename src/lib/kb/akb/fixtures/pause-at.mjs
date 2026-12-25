// Test only: stop a process at one point of the import, so a real kill can land exactly there.
// Preload it with --import. PAUSE_AT names the point; the process prints it and then sleeps.
import fs from "node:fs";

const at = process.env.PAUSE_AT;
let linked = false;

function pause(point) {
	if (point !== at) return;
	fs.writeSync(1, `PAUSED ${point}\n`);
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}

function around(name, before, after = () => undefined) {
	const original = fs[name];
	fs[name] = (...args) => {
		before(...args.map(String));
		const result = original(...args);
		after(...args.map(String));
		return result;
	};
}

if (at) {
	around(
		"renameSync",
		(from) => from.endsWith(".partial") && pause("backup-copied"),
		(from) => from.endsWith(".partial") && pause("backup-saved"),
	);
	around(
		"linkSync",
		() => pause("file-staged"),
		() => {
			linked = true;
			pause("file-linked");
		},
	);
	around("lstatSync", (file) => {
		if (!linked) return;
		// Pinning opens the file first, and checks the app database last, just before it commits.
		if (file.endsWith("akb-primary.db")) pause("before-marker");
		if (file.endsWith("ancharr.db")) pause("before-commit");
	});
	// The first look at the old copy comes right after the commit.
	around(
		"existsSync",
		(file) => file.endsWith("akb.db") && pause("after-commit"),
	);
}
