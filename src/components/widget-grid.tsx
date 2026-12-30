import { useCreateStore, useSelector } from "@tanstack/react-store";
import {
	ArrowDown,
	ArrowUp,
	Check,
	ChevronsDownUp,
	ChevronsUpDown,
	Ellipsis,
	EyeOff,
	Minus,
	Move,
	MoveHorizontal,
	MoveVertical,
	Pencil,
	Pin,
	PinOff,
	Plus,
	RectangleHorizontal,
} from "lucide-react";
import {
	type CSSProperties,
	createContext,
	type KeyboardEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { HeaderAction, PageActions } from "./page-header";
import {
	defaultWidgetLayout,
	edgeScrollStep,
	hideWidget,
	moveWidget,
	nearestWidgetHeight,
	placeWidget,
	readWidgetLayout,
	resolveWidgetScreen,
	responsiveWidgetSpans,
	restoreWidget,
	savedOrder,
	screenLayout,
	undoReset,
	type WidgetHeight,
	type WidgetLayout,
	type WidgetLayoutDefinition,
	type WidgetScreen,
	type WidgetScreenLayout,
	type WidgetSize,
	widgetHeights,
	widgetLayoutStorageKey,
	widgetSizeFromEdge,
	writeWidgetLayout,
} from "./widget-layout";

export type WidgetDefinition = WidgetLayoutDefinition & {
	title: string;
	content: ReactNode;
	pinnable?: boolean;
};

type LayoutController = {
	store: ReturnType<typeof useCreateStore<WidgetLayout>>;
	update: (updater: (current: WidgetLayout) => WidgetLayout) => void;
	/** One edit mode for every grid of a page, so one button starts and ends it. */
	editing: boolean;
	setEditing: (editing: boolean) => void;
};

const LayoutContext = createContext<LayoutController | null>(null);

export function useOptionalWidgetLayout() {
	return useContext(LayoutContext);
}

export function WidgetLayoutProvider({
	userScope,
	children,
}: {
	userScope: string;
	children: ReactNode;
}) {
	const store = useCreateStore(defaultWidgetLayout());
	/** False while an edit could only be kept in this page. */
	const saved = useRef(true);
	useLayoutEffect(() => {
		store.setState(() => readWidgetLayout(userScope));
		// Another tab of this browser saved a change.
		const follow = ({ key }: StorageEvent) => {
			if (saved.current && key === widgetLayoutStorageKey(userScope))
				store.setState((current) => readWidgetLayout(userScope, current));
		};
		window.addEventListener("storage", follow);
		return () => window.removeEventListener("storage", follow);
	}, [store, userScope]);
	const update = useCallback(
		(updater: (current: WidgetLayout) => WidgetLayout) => {
			store.setState((current) => {
				// Another tab may have saved since; only this change goes on top of it.
				const next = updater(
					saved.current ? readWidgetLayout(userScope, current) : current,
				);
				saved.current = writeWidgetLayout(userScope, next);
				return next;
			});
		},
		[store, userScope],
	);
	const [editing, setEditing] = useState(false);
	const value = useMemo(
		() => ({ store, update, editing, setEditing }),
		[store, update, editing],
	);
	return (
		<LayoutContext.Provider value={value}>{children}</LayoutContext.Provider>
	);
}

function useWidgetLayout() {
	const controller = useContext(LayoutContext);
	if (!controller)
		throw new Error("WidgetGrid requires a WidgetLayoutProvider");
	return controller;
}

/** True while the viewport uses the one-column phone layout of the stylesheet. */
function usePhoneViewport() {
	const [phone, setPhone] = useState(false);
	useLayoutEffect(() => {
		const media = window.matchMedia?.("(max-width: 767.98px)");
		if (!media) return;
		const sync = () => setPhone(media.matches);
		sync();
		media.addEventListener("change", sync);
		return () => media.removeEventListener("change", sync);
	}, []);
	return phone;
}

type WidgetStyle = CSSProperties & {
	"--widget-span-phone": number;
	"--widget-span-tablet": number;
	"--widget-span-desktop": number;
};

function widgetStyle(size: WidgetSize): WidgetStyle {
	return {
		"--widget-span-phone": responsiveWidgetSpans(size, 390).span,
		"--widget-span-tablet": responsiveWidgetSpans(size, 768).span,
		"--widget-span-desktop": responsiveWidgetSpans(size, 1440).span,
	};
}

const sizes: readonly WidgetSize[] = [1, 2, 3, 4];
const sizeNames: Record<WidgetSize, string> = {
	1: "Quarter width on desktop",
	2: "Half width on desktop",
	3: "Three-quarter width on desktop",
	4: "Full width",
};
const heights: readonly WidgetHeight[] = [1, 2, 3];
const heightLabels: Record<WidgetHeight, string> = {
	1: "Compact",
	2: "Regular",
	3: "Expanded",
};
const heightIcons: Record<WidgetHeight, typeof Plus> = {
	1: ChevronsDownUp,
	2: RectangleHorizontal,
	3: ChevronsUpDown,
};
const selectedHeightStyle: CSSProperties = {
	borderColor: "var(--primary)",
	color: "var(--primary)",
};

/** The current height of a widget, the height of its content, and its sizes. */
function measureWidget(box: HTMLElement) {
	const inner = box.querySelector<HTMLElement>(".widget-grid-inner");
	const height = box.getBoundingClientRect().height;
	if (!inner) return { height, content: 0, heights: widgetHeights(0) };
	// Content fills a taller tile; its own height shows without that stretch.
	inner.style.alignSelf = "start";
	const { top, height: content } = inner.getBoundingClientRect();
	const urgentBottom = Math.max(
		0,
		...Array.from(
			inner.querySelectorAll("[data-urgent]"),
			(node) => node.getBoundingClientRect().bottom - top,
		),
	);
	inner.style.alignSelf = "";
	return { height, content, heights: widgetHeights(content, urgentBottom) };
}

/**
 * A widget's content at its chosen height. Without a choice it keeps its own
 * height. What does not fit is cut, and "Show all" or keyboard focus opens it.
 */
function WidgetBox({
	title,
	height,
	drag,
	open,
	onOpen,
	children,
}: {
	title: string;
	height?: WidgetHeight;
	drag?: { height: number; snap?: { size: WidgetHeight; height: number } };
	open: boolean;
	onOpen: (open: boolean) => void;
	children: ReactNode;
}) {
	const bodyId = useId();
	const box = useRef<HTMLDivElement>(null);
	const [measured, setMeasured] = useState({
		content: 0,
		compact: 0,
		regular: 0,
	});
	// Only the two short sizes can cut. Each measurement lays out the page anew.
	const short = height === 1 || height === 2;
	const measure = useCallback(() => {
		if (!box.current || !short) return;
		const { content, heights } = measureWidget(box.current);
		setMeasured((last) =>
			last.content === content &&
			last.compact === heights[1] &&
			last.regular === heights[2]
				? last
				: { content, compact: heights[1], regular: heights[2] },
		);
	}, [short]);
	// A warning can appear without a change of size, so every render measures.
	useLayoutEffect(measure);
	useEffect(() => {
		const inner = box.current?.querySelector(".widget-grid-inner");
		if (!inner || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(measure);
		observer.observe(inner);
		return () => observer.disconnect();
	}, [measure]);
	const limit =
		height === 1
			? measured.compact || widgetHeights(0)[1]
			: height === 2
				? measured.regular || widgetHeights(0)[2]
				: undefined;
	const long = limit !== undefined && measured.content > limit + 0.5;
	const cut = drag !== undefined || (long && !open);
	return (
		<div
			ref={box}
			className="widget-grid-box"
			data-sized={height !== undefined || drag ? "true" : undefined}
			data-cut={cut ? "true" : undefined}
			style={
				drag
					? { height: drag.height }
					: height === 3
						? { minHeight: widgetHeights(0)[3] }
						: long && open
							? undefined
							: { height: limit }
			}
		>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: it only sees the focus of the controls inside */}
			<div
				id={bodyId}
				className="widget-grid-content"
				onFocus={({ currentTarget, target }) => {
					if (
						!cut ||
						target.getBoundingClientRect().bottom <=
							currentTarget.getBoundingClientRect().bottom
					)
						return;
					onOpen(true);
					// The browser scrolled to it before there was room to show it.
					setTimeout(() => target.scrollIntoView({ block: "nearest" }));
				}}
			>
				<div className="widget-grid-inner">{children}</div>
			</div>
			{long && (
				<button
					type="button"
					className="widget-show-all"
					aria-expanded={open}
					aria-controls={bodyId}
					aria-label={`${open ? "Show less" : "Show all"} of ${title}`}
					onClick={() => onOpen(!open)}
				>
					{open ? "Show less" : "Show all"}
				</button>
			)}
			{drag?.snap && (
				<div
					aria-hidden
					className="widget-size-guide"
					data-snap-size={drag.snap.size}
					style={{ height: drag.snap.height }}
				>
					<span>{heightLabels[drag.snap.size]}</span>
				</div>
			)}
		</div>
	);
}

type DropTarget = { id: string; after: boolean };
type PointerGesture =
	| {
			id: string;
			pointerId: number;
			kind: "move";
			target: DropTarget | null;
			startX: number;
			startY: number;
			/** Where the pointer is, once it has really moved. */
			pointer?: { x: number; y: number };
	  }
	| {
			id: string;
			pointerId: number;
			kind: "resize";
			axis: "width";
			moved: boolean;
			startX: number;
			startY: number;
			left: number;
			maxWidth: number;
			gridWidth: number;
			columns: 2 | 4;
			gap: number;
	  }
	| {
			id: string;
			pointerId: number;
			kind: "resize";
			axis: "height";
			moved: boolean;
			startX: number;
			startY: number;
			startHeight: number;
			heights: Record<WidgetHeight, number>;
			size?: WidgetHeight;
			/** Where the pointer is, once it has really moved, and how far the page moved under it. */
			pointer?: { y: number };
			scrolled: number;
			/** How long the pointer has been at a screen edge, in ms. */
			atEdge: number;
	  };
type HeightGesture = Extract<PointerGesture, { axis: "height" }>;

/** The dragged height: it follows the finger, and stops at the smallest and the largest size. */
function heightAt(
	{ heights: pixels, startHeight, startY, pointer, scrolled }: HeightGesture,
	extra = 0,
) {
	return Math.max(
		Math.min(startHeight, pixels[1]),
		Math.min(
			Math.max(startHeight, pixels[3]),
			startHeight + (pointer?.y ?? startY) - startY + scrolled + extra,
		),
	);
}

/** The card closest to a point that is over none, unless that is the dragged card. */
function nearestCard(
	grid: HTMLElement | null,
	draggedId: string,
	x: number,
	y: number,
) {
	let nearest: HTMLElement | undefined;
	let least = Number.POSITIVE_INFINITY;
	for (const card of grid?.querySelectorAll<HTMLElement>("[data-widget-id]") ??
		[]) {
		const { top, right, bottom, left } = card.getBoundingClientRect();
		const distance = Math.hypot(
			Math.max(left - x, 0, x - right),
			Math.max(top - y, 0, y - bottom),
		);
		if (distance < least) {
			nearest = card;
			least = distance;
		}
	}
	return nearest?.dataset.widgetId === draggedId ? undefined : nearest;
}

export function WidgetGrid({
	screen,
	definitions,
	label,
	pinnedOnly = false,
}: {
	screen: WidgetScreen;
	definitions: readonly WidgetDefinition[];
	label: string;
	pinnedOnly?: boolean;
}) {
	const { store, update, editing, setEditing } = useWidgetLayout();
	const layout = useSelector(store, (state) => state);
	const [notice, setNotice] = useState("");
	const [openIds, setOpenIds] = useState<readonly string[]>([]);
	const [undoScreen, setUndoScreen] = useState<WidgetScreenLayout | null>(null);
	const [draggingId, setDraggingId] = useState<string | null>(null);
	const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
	const [resizePreview, setResizePreview] = useState<
		| { id: string; axis: "width"; width: number; size: WidgetSize }
		| {
				id: string;
				axis: "height";
				height: number;
				snap?: { size: WidgetHeight; height: number };
		  }
		| null
	>(null);
	const gesture = useRef<PointerGesture | null>(null);
	const listeners = useRef<(() => void) | null>(null);
	const gridRef = useRef<HTMLDivElement>(null);
	const instructionsId = useId();
	const phone = usePhoneViewport();
	useEffect(
		() => () => {
			listeners.current?.();
			// Another page starts without edit mode.
			setEditing(false);
		},
		[setEditing],
	);
	const resolved = resolveWidgetScreen(layout, screen, definitions);
	const hidden = new Set(resolved.hidden);
	const pinned = new Set(layout.pinned);
	const ordered = resolved.order.flatMap((id) => {
		const definition = resolved.byId.get(id);
		return definition ? [{ ...definition, size: resolved.sizes[id] }] : [];
	});
	const visible = ordered.filter(({ id, folded }) =>
		pinnedOnly ? pinned.has(id) : !hidden.has(id) && !folded,
	);

	if (pinnedOnly && visible.length === 0) return null;

	function changeScreen(
		change: (current: WidgetScreenLayout) => WidgetScreenLayout,
		message: string,
	) {
		update((current) => ({
			...current,
			screens: {
				...current.screens,
				[screen]: change(screenLayout(current, screen)),
			},
		}));
		setNotice(message);
	}

	function move(id: string, direction: -1 | 1) {
		const visibleIds = visible.map(({ id: visibleId }) => visibleId);
		if (!visibleIds[visibleIds.indexOf(id) + direction]) return;
		const title = resolved.byId.get(id)?.title ?? "Widget";
		changeScreen(
			(current) => ({
				...current,
				order: savedOrder(
					moveWidget(resolved.fullOrder, visibleIds, id, direction),
					definitions,
				),
			}),
			`${title} moved ${direction < 0 ? "earlier" : "later"}.`,
		);
	}

	function setOpen(id: string, open: boolean) {
		setOpenIds((current) => [
			...current.filter((openId) => openId !== id),
			...(open ? [id] : []),
		]);
	}

	function setHeight(id: string, height: WidgetHeight) {
		setOpen(id, false);
		if (resolved.heights[id] === height) return;
		changeScreen(
			(current) => ({
				...current,
				heights: { ...current.heights, [id]: height },
			}),
			`${resolved.byId.get(id)?.title ?? "Widget"}: ${heightLabels[height]} height.`,
		);
	}

	function resize(id: string, direction: -1 | 1) {
		if (phone) {
			if (resolved.byId.get(id)?.adjustableHeight === false) return;
			const nextHeight =
				heights[heights.indexOf(resolved.heights[id] ?? 2) + direction];
			if (nextHeight) setHeight(id, nextHeight);
			return;
		}
		const title = resolved.byId.get(id)?.title ?? "Widget";
		const currentSize = resolved.sizes[id];
		const nextSize = sizes[sizes.indexOf(currentSize) + direction];
		if (!nextSize) return;
		changeScreen(
			(current) => ({
				...current,
				sizes: { ...current.sizes, [id]: nextSize },
			}),
			`${title}: ${sizeNames[nextSize]}.`,
		);
	}

	function onKeyDown(event: KeyboardEvent<HTMLElement>, id: string) {
		if (!editing || !event.altKey) return;
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		const direction = event.key === "ArrowLeft" ? -1 : 1;
		if (event.shiftKey) resize(id, direction);
		else move(id, direction);
	}

	function onHandleKeyDown(
		event: KeyboardEvent<HTMLButtonElement>,
		id: string,
		kind: "move" | "resize",
	) {
		const direction = ["ArrowLeft", "ArrowUp"].includes(event.key)
			? -1
			: ["ArrowRight", "ArrowDown"].includes(event.key)
				? 1
				: undefined;
		if (!direction) return;
		event.preventDefault();
		event.stopPropagation();
		if (kind === "move") move(id, direction);
		else resize(id, direction);
	}

	function listenToPointer() {
		const move = (event: PointerEvent) => onPointerMove(event);
		const up = (event: PointerEvent) => onPointerUp(event);
		const cancel = (event: PointerEvent) => onPointerCancel(event);
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", up);
		window.addEventListener("pointercancel", cancel);
		// The finger can rest at the edge, so the page scrolls on a timer.
		const scroll = setInterval(() => {
			const active = gesture.current;
			if (!active || (active.kind === "resize" && active.axis === "width"))
				return;
			if (!active.pointer) return;
			const step = edgeScrollStep(active.pointer.y, window.innerHeight);
			if (!step) {
				if (active.kind === "resize") active.atEdge = 0;
				return;
			}
			if (active.kind === "move") {
				window.scrollBy({ top: step, behavior: "instant" });
				findDropTarget(active, active.pointer.x, active.pointer.y);
				return;
			}
			// A pointer that only touches the screen's edge picks a height there; one that stays wants more.
			active.atEdge += 16;
			if (active.atEdge < 250) return;
			// Only while the finger pulls that way and the edge can still follow it.
			if (step > 0 !== active.pointer.y > active.startY) return;
			if (heightAt(active, step) === heightAt(active)) return;
			const before = window.scrollY;
			window.scrollBy({ top: step, behavior: "instant" });
			active.scrolled += window.scrollY - before;
			followHeight(active);
		}, 16);
		listeners.current = () => {
			clearInterval(scroll);
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", up);
			window.removeEventListener("pointercancel", cancel);
			listeners.current = null;
		};
	}

	function onPointerDown(
		event: ReactPointerEvent<HTMLButtonElement>,
		id: string,
		kind: PointerGesture["kind"],
	) {
		if (!editing || (event.pointerType === "mouse" && event.button !== 0))
			return;
		event.preventDefault();
		if (kind === "move") {
			gesture.current = {
				id,
				pointerId: event.pointerId,
				kind,
				target: null,
				startX: event.clientX,
				startY: event.clientY,
			};
			setDraggingId(id);
			listenToPointer();
			return;
		}
		const card = event.currentTarget.closest<HTMLElement>("[data-widget-id]");
		if (phone) {
			const box = card?.querySelector<HTMLElement>(".widget-grid-box");
			if (!box) return;
			// The edge begins at the real height and follows the finger from there.
			const { height, heights } = measureWidget(box);
			gesture.current = {
				id,
				pointerId: event.pointerId,
				kind,
				axis: "height",
				moved: false,
				startX: event.clientX,
				startY: event.clientY,
				startHeight: height,
				heights,
				scrolled: 0,
				atEdge: 0,
			};
			setResizePreview({ id, axis: "height", height });
			listenToPointer();
			return;
		}
		const grid = gridRef.current;
		if (!card || !grid) return;
		const rect = card.getBoundingClientRect();
		const gridRect = grid.getBoundingClientRect();
		// Beside an open Ask a wide screen has two columns as well.
		const columns =
			getComputedStyle(grid).gridTemplateColumns.split(" ").length > 2 ? 4 : 2;
		const gap = 20;
		gesture.current = {
			id,
			pointerId: event.pointerId,
			kind,
			axis: "width",
			moved: false,
			startX: event.clientX,
			startY: event.clientY,
			left: rect.left,
			maxWidth: gridRect.right - rect.left,
			gridWidth: gridRect.width,
			columns,
			gap,
		};
		setResizePreview({
			id,
			axis: "width",
			width: rect.width,
			size: resolved.sizes[id],
		});
		listenToPointer();
	}

	function findDropTarget(
		active: Extract<PointerGesture, { kind: "move" }>,
		x: number,
		y: number,
	) {
		const under = document
			.elementsFromPoint(x, y)
			.map((node) => node.closest<HTMLElement>("[data-widget-id]"))
			.filter((node) => node && gridRef.current?.contains(node));
		const target =
			under.find((node) => node?.dataset.widgetId !== active.id) ??
			// In a gap or past the last card the nearest one counts, but only after a real move.
			(active.pointer && !under.length
				? nearestCard(gridRef.current, active.id, x, y)
				: undefined);
		if (!target) {
			active.target = null;
			setDropTarget(null);
			return;
		}
		const rect = target.getBoundingClientRect();
		const inRow = y >= rect.top && y <= rect.bottom;
		const after =
			y > rect.top + rect.height / 2 ||
			(inRow && x > rect.left + rect.width / 2);
		active.target = { id: target.dataset.widgetId ?? "", after };
		setDropTarget(active.target);
	}

	function followHeight(active: HeightGesture) {
		const height = heightAt(active);
		const size = nearestWidgetHeight(height, active.heights);
		active.size = size;
		setResizePreview({
			id: active.id,
			axis: "height",
			height,
			snap: { size, height: active.heights[size] },
		});
	}

	function onPointerMove(event: PointerEvent) {
		const active = gesture.current;
		if (!active || active.pointerId !== event.pointerId) return;
		if (active.kind === "move") {
			if (
				active.pointer ||
				Math.hypot(
					event.clientX - active.startX,
					event.clientY - active.startY,
				) >= 8
			)
				active.pointer = { x: event.clientX, y: event.clientY };
			findDropTarget(active, event.clientX, event.clientY);
			return;
		}
		if (!active.moved) {
			if (
				Math.hypot(
					event.clientX - active.startX,
					event.clientY - active.startY,
				) < 8
			)
				return;
			active.moved = true;
		}
		if (active.axis === "height") {
			active.pointer = { y: event.clientY };
			followHeight(active);
			return;
		}
		const size = widgetSizeFromEdge(
			active.left,
			event.clientX,
			active.gridWidth,
			active.columns,
			active.gap,
		);
		const width = Math.max(
			80,
			Math.min(active.maxWidth, event.clientX - active.left),
		);
		setResizePreview({ id: active.id, axis: "width", width, size });
	}

	function clearGesture() {
		listeners.current?.();
		gesture.current = null;
		setDraggingId(null);
		setDropTarget(null);
		setResizePreview(null);
	}

	function onPointerUp(event: PointerEvent) {
		const active = gesture.current;
		if (!active || active.pointerId !== event.pointerId) return;
		if (active.kind === "move" && active.target) {
			const target = active.target;
			const title = resolved.byId.get(active.id)?.title ?? "Widget";
			changeScreen(
				(current) => ({
					...current,
					order: savedOrder(
						placeWidget(resolved.fullOrder, active.id, target.id, target.after),
						definitions,
					),
				}),
				`${title} placed ${target.after ? "after" : "before"} ${resolved.byId.get(target.id)?.title ?? "target"}.`,
			);
		} else if (active.kind === "resize") {
			if (!active.moved) {
				clearGesture();
				return;
			}
			const title = resolved.byId.get(active.id)?.title ?? "Widget";
			if (active.axis === "height") {
				if (active.size) setHeight(active.id, active.size);
			} else {
				const nextSize = widgetSizeFromEdge(
					active.left,
					event.clientX,
					active.gridWidth,
					active.columns,
					active.gap,
				);
				changeScreen(
					(current) => ({
						...current,
						sizes: { ...current.sizes, [active.id]: nextSize },
					}),
					`${title}: ${sizeNames[nextSize]}.`,
				);
			}
		}
		clearGesture();
	}

	function onPointerCancel(event: PointerEvent) {
		if (gesture.current?.pointerId !== event.pointerId) return;
		clearGesture();
	}

	return (
		<section className="widget-layout" aria-label={label}>
			{!pinnedOnly && (
				<PageActions>
					<HeaderAction
						icon={editing ? <Check aria-hidden /> : <Pencil aria-hidden />}
						label={editing ? "Done editing" : "Edit layout"}
						onClick={() => {
							setEditing(!editing);
							setNotice(
								editing ? "Layout editing closed." : `Editing ${label}.`,
							);
						}}
					/>
				</PageActions>
			)}
			{editing && !pinnedOnly && (
				<div className="widget-layout-toolbar">
					<button
						type="button"
						className="widget-layout-edit"
						onClick={() => {
							setUndoScreen(screenLayout(layout, screen));
							changeScreen(
								() => ({ order: [], sizes: {}, hidden: [] }),
								`${label} reset to defaults. Pins and the other page are unchanged.`,
							);
						}}
					>
						Reset page
					</button>
					{undoScreen && (
						<button
							type="button"
							className="widget-layout-edit"
							onClick={() => {
								const previous = undoScreen;
								update((current) => ({
									...current,
									screens: {
										...current.screens,
										[screen]: undoReset(
											previous,
											screenLayout(current, screen),
										),
									},
								}));
								setUndoScreen(null);
								setNotice(`${label} reset undone.`);
							}}
						>
							Undo reset
						</button>
					)}
				</div>
			)}
			{editing && (
				<div className="hub-caption" id={instructionsId}>
					<p>
						Drag Move to a highlighted target, or focus it and use arrow keys.{" "}
						{phone
							? "Drag Resize up or down for height, or focus it and use arrow keys."
							: "Drag Resize sideways for width, or focus it and use arrow keys."}{" "}
						Compact is a short tile, Regular is taller, and Expanded shows
						everything. Show all opens a widget that is cut.
					</p>
					<p>
						This browser saves the layout for this organization and account.
						Reset affects only this page; Undo restores its previous layout.
					</p>
				</div>
			)}
			{visible.length > 0 && (
				<div
					ref={gridRef}
					className="widget-grid"
					data-editing={editing ? "true" : undefined}
					data-phone-columns="1"
					data-tablet-columns="2"
					data-desktop-columns="4"
				>
					{visible.map((widget, index) => {
						const height = resolved.heights[widget.id];
						const adjustable = widget.adjustableHeight !== false;
						const step = phone
							? {
									index: heights.indexOf(height ?? 2),
									last: heights.length - 1,
								}
							: { index: sizes.indexOf(widget.size), last: sizes.length - 1 };
						const isPinned = pinned.has(widget.id);
						const preview =
							resizePreview?.id === widget.id ? resizePreview : null;
						// On a phone Resize changes the height, which small parts do not have.
						const resizable = !phone || adjustable;
						const ResizeIcon = phone ? MoveVertical : MoveHorizontal;
						const dropPosition =
							dropTarget?.id === widget.id
								? dropTarget.after
									? "after"
									: "before"
								: undefined;
						return (
							<section
								key={widget.id}
								className="widget-grid-item"
								data-widget-id={widget.id}
								data-widget-size={widget.size}
								data-widget-height={height}
								data-dragging={draggingId === widget.id ? "true" : undefined}
								data-drop-position={dropPosition}
								aria-label={`${widget.title} widget`}
								aria-describedby={editing ? instructionsId : undefined}
								aria-keyshortcuts={
									editing
										? "Alt+ArrowLeft Alt+ArrowRight Alt+Shift+ArrowLeft Alt+Shift+ArrowRight"
										: undefined
								}
								onKeyDown={(event) => onKeyDown(event, widget.id)}
								style={{
									...widgetStyle(
										preview?.axis === "width" ? preview.size : widget.size,
									),
									...(preview?.axis === "width" && { width: preview.width }),
									...(preview && { zIndex: 2 }),
								}}
							>
								{editing && (
									<div className="widget-edit-bar">
										<strong>{widget.title}</strong>
										<div className="widget-edit-actions">
											<button
												type="button"
												className="widget-drag-handle"
												data-drag-handle={widget.id}
												title="Move"
												aria-label={`Move ${widget.title}: drag to a target or use arrow keys`}
												aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
												onKeyDown={(event) =>
													onHandleKeyDown(event, widget.id, "move")
												}
												onPointerDown={(event) =>
													onPointerDown(event, widget.id, "move")
												}
											>
												<Move aria-hidden />
											</button>
											{resizable && (
												<button
													type="button"
													className="widget-resize-handle widget-resize-control"
													data-resize-handle={widget.id}
													title="Resize"
													aria-label={`Resize ${widget.title}: drag its edge or use arrow keys`}
													aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
													onKeyDown={(event) =>
														onHandleKeyDown(event, widget.id, "resize")
													}
													onPointerDown={(event) =>
														onPointerDown(event, widget.id, "resize")
													}
												>
													<ResizeIcon aria-hidden />
												</button>
											)}
											{widget.pinnable && (
												<button
													type="button"
													title={isPinned ? "Unpin" : "Pin"}
													aria-pressed={isPinned}
													aria-label={`${isPinned ? "Unpin" : "Pin"} ${widget.title} ${isPinned ? "from" : "to"} Overview`}
													onClick={() => {
														update((current) => ({
															...current,
															pinned: isPinned
																? current.pinned.filter(
																		(id) => id !== widget.id,
																	)
																: [...current.pinned, widget.id],
														}));
														setNotice(
															`${widget.title} ${isPinned ? "unpinned from" : "pinned to"} Overview.`,
														);
													}}
												>
													{isPinned ? (
														<PinOff aria-hidden />
													) : (
														<Pin aria-hidden />
													)}
												</button>
											)}
											<details className="widget-more">
												<summary
													title="More"
													aria-label={`More actions for ${widget.title}`}
												>
													<Ellipsis aria-hidden />
												</summary>
												<div className="widget-more-actions">
													<button
														type="button"
														aria-label={`Move ${widget.title} earlier`}
														disabled={index === 0}
														onClick={() => move(widget.id, -1)}
													>
														<ArrowUp aria-hidden /> Earlier
													</button>
													<button
														type="button"
														aria-label={`Move ${widget.title} later`}
														disabled={index === visible.length - 1}
														onClick={() => move(widget.id, 1)}
													>
														<ArrowDown aria-hidden /> Later
													</button>
													{resizable && (
														<>
															<button
																type="button"
																className="widget-resize-control"
																aria-label={`Make ${widget.title} smaller`}
																disabled={step.index === 0}
																onClick={() => resize(widget.id, -1)}
															>
																<Minus aria-hidden /> Smaller
															</button>
															<button
																type="button"
																className="widget-resize-control"
																aria-label={`Make ${widget.title} larger`}
																disabled={step.index === step.last}
																onClick={() => resize(widget.id, 1)}
															>
																<Plus aria-hidden /> Larger
															</button>
														</>
													)}
													{!pinnedOnly && widget.hideable !== false && (
														<button
															type="button"
															aria-label={`Hide ${widget.title}`}
															onClick={() =>
																changeScreen(
																	(current) =>
																		hideWidget(current, widget.id, definitions),
																	`${widget.title} hidden.`,
																)
															}
														>
															<EyeOff aria-hidden /> Hide
														</button>
													)}
												</div>
											</details>
										</div>
										{adjustable && (
											<fieldset className="min-w-0">
												<legend className="hub-caption mb-1.5">
													Height: {height ? heightLabels[height] : "Automatic"}
												</legend>
												<div className="widget-edit-actions">
													{heights.map((option) => {
														const HeightIcon = heightIcons[option];
														return (
															<button
																key={option}
																type="button"
																data-height-option={option}
																aria-pressed={option === height}
																title={heightLabels[option]}
																aria-label={`${heightLabels[option]} height for ${widget.title}`}
																style={
																	option === height
																		? selectedHeightStyle
																		: undefined
																}
																onClick={() => setHeight(widget.id, option)}
															>
																<HeightIcon aria-hidden />
															</button>
														);
													})}
												</div>
											</fieldset>
										)}
									</div>
								)}
								<WidgetBox
									title={widget.title}
									height={height}
									drag={preview?.axis === "height" ? preview : undefined}
									open={openIds.includes(widget.id)}
									onOpen={(open) => setOpen(widget.id, open)}
								>
									{widget.content}
								</WidgetBox>
							</section>
						);
					})}
				</div>
			)}
			{!pinnedOnly && visible.length === 0 && (
				<p className="hub-caption">
					All widgets are hidden. Choose Edit layout to restore one.
				</p>
			)}
			{editing && !pinnedOnly && resolved.hidden.length > 0 && (
				<section className="widget-hidden" aria-label="Hidden widgets">
					<strong>Hidden widgets</strong>
					{resolved.hidden.map((id) => (
						<div key={id}>
							<span>{resolved.byId.get(id)?.title ?? id}</span>
							<button
								type="button"
								aria-label={`Restore ${resolved.byId.get(id)?.title ?? id}`}
								onClick={() =>
									changeScreen(
										(current) =>
											restoreWidget(current, resolved.byId.get(id) ?? { id }),
										`${resolved.byId.get(id)?.title ?? id} restored.`,
									)
								}
							>
								Restore
							</button>
						</div>
					))}
				</section>
			)}
			<output className="sr-only" aria-live="polite" aria-atomic="true">
				{notice}
			</output>
		</section>
	);
}
