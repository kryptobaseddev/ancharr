import { cn } from "cn";
import { ArrowLeft, type LucideIcon, Plus } from "lucide-react";
import {
	type ComponentProps,
	createContext,
	type ReactElement,
	type ReactNode,
	type Ref,
	useContext,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "./ui/button";

type Back = { label: string; onClick: () => void };

/** What the hub gives every page: the place for its actions, and a phone's way back. */
export const PageFrame = createContext<{
	slot: HTMLElement | null;
	back?: Back;
}>({ slot: null });

/** The one header of every page: title left, actions right on the same line. */
export function PageHeader({
	id,
	title,
	subtitle,
	back,
	actions,
	actionsRef,
	embedded = false,
	children,
}: {
	id?: string;
	title: ReactNode;
	subtitle?: ReactNode;
	/** Shown at every width; without it a phone gets the way back the hub gives. */
	back?: Back;
	actions?: ReactNode;
	/** Where the page below puts its own actions, see PageActions. */
	actionsRef?: Ref<HTMLDivElement>;
	/** Inside another page the title is a smaller, lower heading. */
	embedded?: boolean;
	children?: ReactNode;
}): ReactElement {
	const frame = useContext(PageFrame);
	const shownBack = back ?? (embedded ? undefined : frame.back);
	const Title = embedded ? "h3" : "h1";
	return (
		<header className="hub-page-header">
			<div className="hub-page-title">
				{shownBack && (
					<button
						type="button"
						className={back ? "page-back" : "page-back md:hidden"}
						aria-label={shownBack.label}
						title={shownBack.label}
						onClick={shownBack.onClick}
					>
						<ArrowLeft aria-hidden />
					</button>
				)}
				<Title id={id} className={embedded ? "hub-heading" : "hub-title"}>
					{title}
				</Title>
				<div ref={actionsRef} className="page-actions">
					{actions}
				</div>
			</div>
			{subtitle && <div className="page-subtitle">{subtitle}</div>}
			{children}
		</header>
	);
}

/** An action in the page header: an icon on small screens, icon and text on wide ones. */
export function HeaderAction({
	icon,
	label,
	className = "",
	...props
}: Omit<ComponentProps<typeof Button>, "children"> & {
	icon: ReactNode;
	label: string;
}): ReactElement {
	return (
		<Button
			type="button"
			variant="outline"
			aria-label={label}
			title={label}
			{...props}
			className={cn(
				"page-action size-11 rounded-xl p-0 has-[>svg]:p-0 lg:w-auto lg:px-3.5 lg:has-[>svg]:px-3.5",
				className,
			)}
		>
			{icon}
			<span className="page-action-label">{label}</span>
		</Button>
	);
}

/** What is added, with a plus on its corner, so every add button says what it adds. */
export function AddIcon({ of: Icon }: { of: LucideIcon }): ReactElement {
	return (
		<span aria-hidden className="add-icon">
			<Icon />
			<Plus />
		</span>
	);
}

/** Puts a page's own actions in the header above it, or where they stand without a header. */
export function PageActions({ children }: { children: ReactNode }): ReactNode {
	const { slot } = useContext(PageFrame);
	return slot ? createPortal(children, slot) : children;
}
