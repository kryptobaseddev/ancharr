import {
	Component,
	type ComponentType,
	Suspense,
	type SuspenseProps,
	useEffect,
	useState,
} from "react";
import { Button } from "./ui/button";

/** A failed request for code shows on the screen it was for, never on the one that was hovered.
 * Until somebody opens that screen, a failure is forgotten, so the click asks again; after that
 * it stays, as with React.lazy, until the owner reloads. */
export function lazyScreen<P extends object>(
	load: () => Promise<{ default: ComponentType<P> }>,
) {
	let request: Promise<ComponentType<P>> | undefined;
	let loaded: ComponentType<P> | undefined;
	let opened = false;
	function preload() {
		request ??= load().then(
			(module) => {
				loaded = module.default;
				return loaded;
			},
			() => {
				function Unavailable(): never {
					throw new Error("View unavailable");
				}
				// Without a view the screen would wait for ever, and its boundary say nothing.
				if (opened) loaded = Unavailable;
				else request = undefined;
				return Unavailable;
			},
		);
		return request;
	}
	/** The request a render waits for, or nothing once the code is here. */
	function open() {
		opened = true;
		return loaded ? undefined : preload();
	}
	function Screen(props: P) {
		if (!loaded) throw open();
		const View = loaded;
		return <View {...props} />;
	}
	return Object.assign(Screen, { preload, open });
}

type Preloads = { preload: () => Promise<unknown> };

/** Ask for a screen's code as soon as somebody points at its control or reaches it by keyboard. */
export function intent(...screens: readonly (Preloads | (() => unknown))[]) {
	const preload = () => {
		for (const screen of screens)
			void ("preload" in screen ? screen.preload() : screen());
	};
	return { onPointerEnter: preload, onFocus: preload };
}

/** Start siblings together and suspend the route transition before mounting any
 * of its new, independently keyed screen or dialog boundaries. */
export function useScreens(
	screens: readonly { open: () => Promise<unknown> | undefined }[],
) {
	const requests = screens.map((screen) => screen.open());
	for (const request of requests) if (request) throw request;
}

/** Announce a navigation immediately. Only sustained waits need visible feedback, below the header
 * so that it covers no control. */
export function ScreenStatus({ label }: { label?: string }) {
	const [visible, setVisible] = useState<string>();
	useEffect(() => {
		if (!label) return setVisible(undefined);
		const timer = setTimeout(() => setVisible(label), 200);
		return () => clearTimeout(timer);
	}, [label]);
	return (
		<output
			aria-live="polite"
			className={
				label && visible === label
					? "pointer-events-none fixed top-[4.25rem] left-1/2 z-[60] -translate-x-1/2 rounded-md border bg-card px-4 py-2 text-sm shadow"
					: "sr-only"
			}
		>
			{label && `Loading ${label}…`}
		</output>
	);
}

/** Keep failures local. The hub keys each screen and dialog by destination. */
export class SuspenseBoundary extends Component<SuspenseProps> {
	state = { failed: false };

	static getDerivedStateFromError(_error: unknown) {
		return { failed: true };
	}

	render() {
		if (!this.state.failed) return <Suspense {...this.props} />;
		return (
			<section className="hub-card space-y-3">
				<p role="alert">
					This view couldn’t load. Reload the page to try again.
				</p>
				<Button
					className="h-11"
					type="button"
					onClick={() => window.location.reload()}
				>
					Reload page
				</Button>
			</section>
		);
	}
}
