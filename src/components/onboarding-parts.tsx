/** Field messages from TanStack Form validators, announced as alerts. */
export function FieldError({
	id,
	errors,
}: {
	id: string;
	errors: readonly unknown[];
}) {
	const messages = errors
		.map((error) => {
			if (typeof error === "string") return error;
			if (error && typeof error === "object" && "message" in error) {
				return typeof error.message === "string" ? error.message : "";
			}
			return "";
		})
		.filter(Boolean);
	if (!messages.length) return null;
	return (
		<p id={id} role="alert" className="text-sm text-(--ancharr-warning)">
			{messages.join(" ")}
		</p>
	);
}

/** Segmented progress for wizard steps; `current` of "done" marks every step complete. */
export function StepBar({
	steps,
	current,
}: {
	steps: [id: string, label: string][];
	current: string;
}) {
	const done = current === "done";
	const position = steps.findIndex(([id]) => id === current);
	return (
		<ol
			aria-label="Setup steps"
			className="grid gap-1.5"
			style={{ gridTemplateColumns: `repeat(${steps.length}, 1fr)` }}
		>
			{steps.map(([id, label], i) => (
				<li
					key={id}
					aria-current={id === current ? "step" : undefined}
					className={`h-1.5 rounded-full ${
						done || i <= position ? "bg-primary" : "bg-secondary"
					}`}
				>
					<span className="sr-only">
						{label}
						{done || i < position ? " · Complete" : ""}
					</span>
				</li>
			))}
		</ol>
	);
}
