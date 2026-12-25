import type { ComponentProps, ReactElement } from "react";
import { cn } from "#/lib/utils";
import { Input } from "./input";

/**
 * A key or password for another system. Browsers offer to save whatever is in a password field as
 * the login of this site, whatever autocomplete says, so this is a text field that CSS masks.
 */
export function SecretInput({
	className,
	...props
}: Omit<ComponentProps<typeof Input>, "type">): ReactElement {
	return (
		<Input
			autoCapitalize="off"
			autoComplete="off"
			data-1p-ignore
			data-bwignore
			data-lpignore="true"
			spellCheck={false}
			{...props}
			type="text"
			className={cn("secret-input h-11", className)}
		/>
	);
}
