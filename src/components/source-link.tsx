import { ANCHARR_VERSION } from "#/lib/version";

export function SourceLink() {
	return (
		<a
			className="inline-flex min-h-11 items-center justify-center text-sm underline underline-offset-4"
			href={`https://github.com/kryptobaseddev/ancharr/tree/v${ANCHARR_VERSION}`}
			target="_blank"
			rel="noopener noreferrer"
		>
			Ancharr v{ANCHARR_VERSION} source code (AGPL-3.0)
		</a>
	);
}
