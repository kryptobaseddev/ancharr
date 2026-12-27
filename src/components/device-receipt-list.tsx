import {
	AlertCircle,
	CheckCircle2,
	Circle,
	CircleDashed,
	Minus,
} from "lucide-react";
import type { ReactNode } from "react";
import type { ReceiptLine } from "./device-receipt";

const states = {
	done: { word: "Done", Icon: CheckCircle2, tone: "text-primary" },
	skipped: { word: "Not wanted", Icon: Minus, tone: "text-(--subtle)" },
	failed: {
		word: "Failed",
		Icon: AlertCircle,
		tone: "text-(--ancharr-warning)",
	},
	attention: {
		word: "Needs attention",
		Icon: AlertCircle,
		tone: "text-(--ancharr-warning)",
	},
	open: {
		word: "Still to do",
		Icon: Circle,
		tone: "text-(--ancharr-secondary)",
	},
	example: {
		word: "Example",
		Icon: CircleDashed,
		tone: "text-(--subtle)",
	},
};

/** What was really set up for one device, each part with its proof time and its own next step. */
export function DeviceReceiptList({
	lines,
	actions,
}: {
	lines: ReceiptLine[];
	actions: Partial<Record<ReceiptLine["id"], ReactNode>>;
}) {
	return (
		<ul
			aria-label="What was set up"
			className="divide-y rounded-2xl border bg-card px-4"
		>
			{lines.map(({ id, title, state, detail, at }) => {
				const { word, Icon, tone } = states[state];
				return (
					<li key={id} data-receipt={`${id}:${state}`} className="py-3">
						<div className="flex items-start gap-3">
							<Icon aria-hidden className={`mt-0.5 size-5 shrink-0 ${tone}`} />
							<div className="min-w-0 flex-1 wrap-anywhere">
								<p className="flex flex-wrap items-baseline justify-between gap-x-3">
									<span className="font-medium">{title}</span>
									<span className={`text-[13px] ${tone}`}>{word}</span>
								</p>
								<p className="hub-caption">{detail}</p>
								{at && (
									<p className="hub-caption">
										Checked{" "}
										<time dateTime={at}>{new Date(at).toLocaleString()}</time>
									</p>
								)}
							</div>
						</div>
						{actions[id] && <div className="mt-2 pl-8">{actions[id]}</div>}
					</li>
				);
			})}
		</ul>
	);
}
