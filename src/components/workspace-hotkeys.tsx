import {
	useFormatForDisplay,
	useHotkey,
	useHotkeyRegistrations,
} from "@tanstack/react-hotkeys";
/** Workspace shortcuts with registration-driven help and typing-safe defaults. */
export function WorkspaceHotkeys({
	addLabel,
	onSearch,
	onAdd,
	onHelp,
}: {
	addLabel?: string;
	onSearch: () => void;
	onAdd: () => void;
	onHelp: () => void;
}) {
	useHotkey("Alt+K", onSearch, {
		ignoreInputs: true,
		requireReset: true,
		meta: { name: "Search dashboard", group: "Workspace" },
	});
	useHotkey("Alt+Shift+A", onAdd, {
		enabled: !!addLabel,
		ignoreInputs: true,
		requireReset: true,
		meta: { name: addLabel, group: "Workspace" },
	});
	useHotkey("Alt+/", onHelp, {
		ignoreInputs: true,
		requireReset: true,
		meta: { name: "Show keyboard shortcuts", group: "Workspace" },
	});
	return null;
}

/** Present current registrations inside the search panel without re-registering them. */
export function ShortcutHelp() {
	const hotkeys = useHotkeyRegistrations();
	const formatForDisplay = useFormatForDisplay();
	return (
		<section className="mt-4 border-t pt-3" data-shortcut-help>
			<h3 className="text-sm font-medium">Keyboard shortcuts</h3>
			<p className="hub-caption mt-2">Shortcuts are off while you type.</p>
			<ul className="mt-3 space-y-2">
				{hotkeys
					.filter((registration) => registration.options.meta?.name)
					.map((registration) => (
						<li
							className="flex flex-wrap items-center justify-between gap-2 text-sm"
							key={registration.id}
						>
							<span>{registration.options.meta?.name}</span>
							<kbd>{formatForDisplay(registration.hotkey)}</kbd>
						</li>
					))}
			</ul>
		</section>
	);
}
