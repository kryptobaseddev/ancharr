import { type ComponentProps, Suspense } from "react";
import { lazyScreen } from "./lazy-screen";

export const NetworkProfileForm = lazyScreen(async () => ({
	default: (await import("./network-profile-form")).NetworkProfileSetup,
}));

/** Load first-run network validation only when the profile needs attention. */
export function NetworkProfileSetup(
	props: ComponentProps<typeof NetworkProfileForm>,
) {
	return (
		<Suspense
			fallback={
				<output className="block hub-caption" aria-busy="true">
					Loading network profile…
				</output>
			}
		>
			<NetworkProfileForm {...props} />
		</Suspense>
	);
}
