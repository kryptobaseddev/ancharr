export type WidgetScreen = "overview" | "smart";
export type WidgetSize = 1 | 2 | 3 | 4;
export type WidgetHeight = 1 | 2 | 3;

export type WidgetScreenLayout = {
	order: string[];
	sizes: Record<string, WidgetSize>;
	heights?: Record<string, WidgetHeight>;
	hidden: string[];
};

export type WidgetLayout = {
	version: 1;
	screens: Record<WidgetScreen, WidgetScreenLayout>;
	pinned: string[];
};

export type WidgetLayoutDefinition = {
	id: string;
	defaultSize?: WidgetSize;
	hideable?: boolean;
	/** False for small parts, and for content that no size may cut. */
	adjustableHeight?: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWidgetId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 160;
}

function widgetIds(value: unknown): string[] {
	return Array.isArray(value) ? value.filter(isWidgetId).slice(0, 100) : [];
}

function isSize(value: unknown): value is WidgetSize {
	return value === 1 || value === 2 || value === 3 || value === 4;
}

function isHeight(value: unknown): value is WidgetHeight {
	return value === 1 || value === 2 || value === 3;
}

function validEntries<T extends number>(
	value: unknown,
	valid: (entry: unknown) => entry is T,
): Record<string, T> {
	if (!isRecord(value)) return {};
	return Object.fromEntries(
		Object.entries(value)
			.filter(
				(entry): entry is [string, T] =>
					isWidgetId(entry[0]) && valid(entry[1]),
			)
			.slice(0, 100),
	);
}

/** Every valid saved value; a value that is not valid falls back alone. */
function readScreenLayout(value: unknown): WidgetScreenLayout {
	const saved = isRecord(value) ? value : {};
	const heights = validEntries(saved.heights, isHeight);
	return {
		order: widgetIds(saved.order),
		sizes: validEntries(saved.sizes, isSize),
		...(Object.keys(heights).length > 0 && { heights }),
		hidden: widgetIds(saved.hidden),
	};
}

export function defaultWidgetLayout(): WidgetLayout {
	return {
		version: 1,
		screens: {
			overview: { order: [], sizes: {}, hidden: [] },
			smart: { order: [], sizes: {}, hidden: [] },
		},
		pinned: [],
	};
}

export function widgetLayoutStorageKey(userScope: string) {
	return `ancharr:widget-layout:v1:${userScope}`;
}

export function parseWidgetLayout(raw: string | null): WidgetLayout {
	if (!raw) return defaultWidgetLayout();
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!isRecord(parsed) || parsed.version !== 1) return defaultWidgetLayout();
		const screens = isRecord(parsed.screens) ? parsed.screens : {};
		return {
			version: 1,
			screens: {
				overview: readScreenLayout(screens.overview),
				smart: readScreenLayout(screens.smart),
			},
			pinned: widgetIds(parsed.pinned),
		};
	} catch {
		return defaultWidgetLayout();
	}
}

/** The saved layout, or the fallback when nothing is saved or storage cannot be read. */
export function readWidgetLayout(
	userScope: string,
	fallback = defaultWidgetLayout(),
): WidgetLayout {
	try {
		if (typeof window === "undefined") return fallback;
		const raw = window.localStorage.getItem(widgetLayoutStorageKey(userScope));
		return raw ? parseWidgetLayout(raw) : fallback;
	} catch {
		return fallback;
	}
}

/** Whether the layout was saved. */
export function writeWidgetLayout(userScope: string, layout: WidgetLayout) {
	try {
		window.localStorage.setItem(
			widgetLayoutStorageKey(userScope),
			JSON.stringify(layout),
		);
		return true;
	} catch {
		// Storage can be denied or full; the current page still keeps the edit.
		return false;
	}
}

export function resolveWidgetScreen<T extends WidgetLayoutDefinition>(
	layout: WidgetLayout,
	screen: WidgetScreen,
	definitions: readonly T[],
): Omit<WidgetScreenLayout, "heights"> & {
	/** Only the heights somebody chose; every other widget keeps its own. */
	heights: Record<string, WidgetHeight | undefined>;
	byId: Map<string, T>;
} {
	const saved = layout.screens[screen];
	const byId = new Map(
		definitions.map((definition) => [definition.id, definition]),
	);
	const known = new Set(definitions.map(({ id }) => id));
	const order = [
		...saved.order.filter(
			(id, index) => known.has(id) && saved.order.indexOf(id) === index,
		),
		...definitions
			.map(({ id }) => id)
			.filter((id) => !saved.order.includes(id)),
	];
	const sizes = Object.fromEntries(
		definitions.map(({ id, defaultSize = 2 }) => [
			id,
			saved.sizes[id] ?? defaultSize,
		]),
	);
	const heights = Object.fromEntries(
		definitions.map(({ id, adjustableHeight }) => [
			id,
			adjustableHeight === false ? undefined : saved.heights?.[id],
		]),
	);
	const hidden = saved.hidden.filter(
		(id, index) =>
			known.has(id) &&
			byId.get(id)?.hideable !== false &&
			saved.hidden.indexOf(id) === index,
	);
	return { order, sizes, heights, hidden, byId };
}

export function moveWidget(
	order: readonly string[],
	visible: readonly string[],
	id: string,
	direction: -1 | 1,
) {
	const from = visible.indexOf(id);
	const targetId = visible[from + direction];
	if (from < 0 || !targetId) return [...order];
	const next = [...order];
	const first = next.indexOf(id);
	const second = next.indexOf(targetId);
	[next[first], next[second]] = [next[second], next[first]];
	return next;
}

export function placeWidget(
	order: readonly string[],
	sourceId: string,
	targetId: string,
	after: boolean,
) {
	if (sourceId === targetId) return [...order];
	const remaining = order.filter((id) => id !== sourceId);
	const target = remaining.indexOf(targetId);
	if (target < 0 || !order.includes(sourceId)) return [...order];
	remaining.splice(target + (after ? 1 : 0), 0, sourceId);
	return remaining;
}

export function responsiveWidgetSpans(size: WidgetSize, width: number) {
	const columns = width >= 1024 ? 4 : width >= 768 ? 2 : 1;
	const span = width >= 1024 ? size : width >= 768 ? (size >= 3 ? 2 : 1) : 1;
	return { columns, span };
}

export function widgetSizeFromEdge(
	left: number,
	pointerX: number,
	gridWidth: number,
	columns: 2 | 4,
	gap = 20,
): WidgetSize {
	const columnWidth = (gridWidth - gap * (columns - 1)) / columns;
	const span = Math.max(
		1,
		Math.min(columns, Math.round((pointerX - left) / columnWidth)),
	);
	if (columns === 4) return span as WidgetSize;
	return span === 1 ? 1 : 4;
}

/** Height of the "Show all" row at the bottom of a cut widget. */
export const showAllHeight = 44;

/**
 * Pixel height of each size for one widget: compact and regular are fixed,
 * expanded fits everything. Approvals and warnings end at `urgentBottom`; the
 * two short sizes grow until these are in view.
 */
export function widgetHeights(
	contentHeight: number,
	urgentBottom = 0,
): Record<WidgetHeight, number> {
	const urgent = urgentBottom
		? Math.min(contentHeight, urgentBottom + showAllHeight)
		: 0;
	return {
		1: Math.max(120, urgent),
		2: Math.max(220, urgent),
		3: Math.max(360, contentHeight),
	};
}

/** The size nearest to a dragged height. */
export function nearestWidgetHeight(
	pixels: number,
	heights: Record<WidgetHeight, number>,
): WidgetHeight {
	return ([1, 2, 3] as const).reduce((nearest, height) =>
		Math.abs(pixels - heights[height]) < Math.abs(pixels - heights[nearest])
			? height
			: nearest,
	);
}

/** Pixels to scroll per tick while a widget is dragged near a screen edge. */
export function edgeScrollStep(pointerY: number, viewportHeight: number) {
	const zone = 96;
	const depth =
		pointerY < zone
			? pointerY - zone
			: pointerY > viewportHeight - zone
				? pointerY - (viewportHeight - zone)
				: 0;
	return Math.round((Math.max(-zone, Math.min(zone, depth)) / zone) * 16);
}
