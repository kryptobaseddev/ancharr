import { type ReactElement, useEffect, useState } from "react";
import { useOnlineStatus } from "#/lib/offline-status";
import { sessionRequest } from "#/lib/owner-request";
import type { ProxyState } from "#/lib/trusted-proxy.server";
import { ANCHARR_VERSION } from "#/lib/version";
import { OfflineReadOnlyNotice } from "./offline-notice";
import { refusal } from "./setup-agent-client";
import { Button } from "./ui/button";

type Answer = "yes" | "no";

function proxyTitle(proxy: Exclude<ProxyState, { state: "none" }>): string {
	if (proxy.state === "advice") return "Ancharr cannot tell its visitors apart";
	// Docker's "container.network"; the owner knows the first part.
	const name =
		"container" in proxy ? proxy.container.replace(/\.[^.]*$/, "") : "";
	return proxy.state === "trusted"
		? `“${name}” is your proxy`
		: `Is “${name}” your own proxy?`;
}

/** The question in plain words. Settled answers show only in Admin, where they can be changed. */
export function ProxyCard({
	proxy,
	settled = false,
	busy,
	onAnswer,
}: {
	proxy: ProxyState;
	settled?: boolean;
	busy: boolean;
	onAnswer: (answer: Answer) => void;
}): ReactElement | null {
	if (proxy.state === "none") return null;
	const done = proxy.state === "trusted" || proxy.declined;
	if (done && !settled) return null;
	const button = (answer: Answer, label: string, first = false) => (
		<Button
			type="button"
			variant={first ? "default" : "outline"}
			className="min-h-11"
			disabled={busy}
			aria-disabled={busy}
			onClick={() => {
				if (!busy) onAnswer(answer);
			}}
		>
			{label}
		</Button>
	);
	return (
		<section className="hub-card max-w-2xl space-y-3" aria-busy={busy}>
			<h2 className="hub-heading wrap-anywhere">{proxyTitle(proxy)}</h2>
			{proxy.state === "advice" ? (
				<>
					<p className="text-sm text-(--ancharr-secondary)">
						You opened Ancharr through another program, but Ancharr cannot check
						that it is your proxy and nothing else. So everybody shares one
						limit for wrong passwords, and one person’s mistakes can make you
						wait too.
					</p>
					<p className="text-sm text-(--ancharr-secondary)">
						{proxy.address.includes(":")
							? "Your proxy reaches Ancharr over IPv6, and Ancharr can check a proxy only over IPv4. To fix it, turn IPv6 off for the Docker network they share. Then open Ancharr again: it asks you one question. "
							: proxy.otherNetwork
								? "Ancharr is on several Docker networks, and it can check a proxy only on its main one. To fix it, connect Ancharr only to the network it shares with your proxy; the guide shows how, and what to do if it needs the others too. Then open Ancharr again: it asks you one question. "
								: "To fix it, put your proxy (such as Nginx Proxy Manager) and Ancharr on one Docker network that you made for them, and let the proxy forward to Ancharr’s container name, port 3077. Then open Ancharr again: it asks you one question. "}
						<a
							className="underline underline-offset-4"
							href={`https://github.com/kryptobaseddev/ancharr/blob/v${ANCHARR_VERSION}/INSTALL.md#enable-remote-https-access`}
							target="_blank"
							rel="noopener noreferrer"
						>
							Read the guide
						</a>
						, also if your proxy does not run in Docker on the same machine.
					</p>
				</>
			) : (
				<p className="text-sm text-(--ancharr-secondary) wrap-anywhere">
					{proxy.state === "trusted"
						? `Ancharr believes what it says about who is visiting, so wrong passwords count for each visitor alone. This ends by itself when ${proxy.address} is no longer this container.`
						: `You opened Ancharr through this container (${proxy.address}). Say yes only if it is the program where you set up Ancharr’s web address, such as Nginx Proxy Manager. Wrong passwords then count for each visitor alone, so nobody else’s mistakes make you wait. It works at once. If you say yes to anything else, someone could guess passwords through it without being slowed down.`}
				</p>
			)}
			{proxy.state === "ask" && proxy.declined && (
				<p className="text-sm">You said no. You can still change that.</p>
			)}
			<div className="flex flex-wrap gap-2">
				{proxy.state === "ask" && button("yes", "Yes, it is my proxy", true)}
				{proxy.state === "ask" && !proxy.declined && button("no", "No")}
				{proxy.state === "trusted" && button("no", "Stop trusting it")}
				{proxy.state === "advice" &&
					!proxy.declined &&
					button("no", "Hide this")}
			</div>
		</section>
	);
}

/** The proxy an administrator came through. Stays "none" when it cannot load. */
export function useProxyState(enabled = true) {
	const [proxy, setProxy] = useState<ProxyState>({ state: "none" });
	const online = useOnlineStatus();
	useEffect(() => {
		if (!online || !enabled) return;
		sessionRequest<ProxyState>("/api/setup?proxy")
			.then(setProxy)
			.catch(() => undefined);
	}, [online, enabled]);
	return [proxy, setProxy] as const;
}

/** The question in one line, while it waits for an answer. */
export function proxyWaits(proxy: ProxyState): string | undefined {
	if ((proxy.state !== "ask" && proxy.state !== "advice") || proxy.declined)
		return undefined;
	return proxyTitle(proxy);
}

/** Asks an administrator about the proxy they came through. Silent when it cannot load. */
export function ProxyQuestion({
	settled,
}: {
	settled?: boolean;
}): ReactElement | null {
	const [proxy, setProxy] = useProxyState();
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const online = useOnlineStatus();

	async function answer(choice: Answer) {
		if (proxy.state === "none" || !online) return;
		setBusy(true);
		setMessage("");
		try {
			setProxy(
				await sessionRequest<ProxyState>("/api/setup?proxy", {
					answer: choice,
					address: proxy.address,
					...("container" in proxy && { container: proxy.container }),
				}),
			);
			setMessage(
				choice === "yes"
					? "Saved. Wrong passwords now count for each visitor alone."
					: "Saved. You can change this in Admin settings.",
			);
		} catch (reason) {
			setMessage(
				(await refusal(reason))?.error ??
					"Could not reach the hub, so this may not have been saved. Reload to check.",
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<>
			{proxy.state !== "none" && (
				<OfflineReadOnlyNotice message="Proxy trust changes are disabled while offline." />
			)}
			<output className="block text-sm empty:hidden">{message}</output>
			<ProxyCard
				proxy={proxy}
				settled={settled}
				busy={busy || !online}
				onAnswer={(choice) => void answer(choice)}
			/>
		</>
	);
}
