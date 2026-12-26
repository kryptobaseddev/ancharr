import { useEffect, useRef, useState } from "react";
import {
	type AuthCaptchaConfig,
	captchaProviderLabel,
} from "#/lib/auth-captcha";
import {
	captchaResetEvent,
	loadCaptchaScript,
	setCaptchaToken,
} from "#/lib/captcha-client";

type WidgetApi = {
	render: (
		element: HTMLElement,
		options: Record<string, unknown>,
	) => string | number;
	reset: (id: string | number) => void;
	remove?: (id: string | number) => void;
};

declare global {
	interface Window {
		turnstile?: WidgetApi;
		hcaptcha?: WidgetApi;
		captchaFox?: WidgetApi;
	}
}

export function AuthCaptcha({ config }: { config: AuthCaptchaConfig }) {
	const container = useRef<HTMLFieldSetElement>(null);
	const widget = useRef<string | number>("");
	const [ready, setReady] = useState(false);
	const [error, setError] = useState("");

	useEffect(() => {
		let active = true;
		setReady(false);
		setError("");
		void loadCaptchaScript(config)
			.then(() => {
				if (!active || config.provider === "vercel-botid") return;
				if (config.provider === "google-recaptcha") {
					if (!window.grecaptcha)
						throw new Error("reCAPTCHA is unavailable after loading.");
					setReady(true);
					return;
				}
				const api =
					config.provider === "cloudflare-turnstile"
						? window.turnstile
						: config.provider === "hcaptcha"
							? window.hcaptcha
							: window.captchaFox;
				if (!api || !container.current)
					throw new Error("The bot verification widget is unavailable.");
				widget.current = api.render(container.current, {
					sitekey: config.siteKey,
					action: "ancharr-auth",
					callback: setCaptchaToken,
					"expired-callback": () => setCaptchaToken(""),
				});
				setReady(true);
			})
			.catch((cause) => {
				if (active)
					setError(
						cause instanceof Error
							? cause.message
							: "Bot verification is unavailable.",
					);
			});
		return () => {
			active = false;
			setCaptchaToken("");
		};
	}, [config]);

	useEffect(() => {
		const reset = () => {
			setCaptchaToken("");
			const api =
				config.provider === "cloudflare-turnstile"
					? window.turnstile
					: config.provider === "hcaptcha"
						? window.hcaptcha
						: config.provider === "captchafox"
							? window.captchaFox
							: undefined;
			if (api && widget.current !== "") api.reset(widget.current);
		};
		window.addEventListener(captchaResetEvent, reset);
		return () => window.removeEventListener(captchaResetEvent, reset);
	}, [config.provider]);

	if (config.provider === "vercel-botid") return null;
	const label = captchaProviderLabel(config.provider);
	return (
		<div className="auth-captcha">
			{config.provider !== "google-recaptcha" && (
				<fieldset
					ref={container}
					className="contents"
					aria-label={`${label} verification`}
				/>
			)}
			<p className="auth-hint">
				{ready
					? `${label} protection is active.`
					: `Loading ${label} protection…`}
			</p>
			{error && (
				<p className="auth-error" role="alert">
					{error}
				</p>
			)}
			<details>
				<summary>Having trouble with bot verification?</summary>
				<p className="auth-hint">
					Use a passkey when available, or ask the hub owner for help with
					account recovery.
				</p>
			</details>
		</div>
	);
}
