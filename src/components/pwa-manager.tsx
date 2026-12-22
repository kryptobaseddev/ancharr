import { useEffect, useRef, useState } from "react";

interface InstallPromptEvent extends Event {
	prompt: () => Promise<unknown>;
}

export function PwaManager() {
	const installPrompt = useRef<InstallPromptEvent | null>(null);
	const [installAvailable, setInstallAvailable] = useState(false);
	const [installing, setInstalling] = useState(false);
	const [online, setOnline] = useState(true);
	const [updateReady, setUpdateReady] = useState(false);
	const [announcement, setAnnouncement] = useState("");

	useEffect(() => {
		const onInstallPrompt = (event: Event) => {
			event.preventDefault();
			installPrompt.current = event as InstallPromptEvent;
			setInstallAvailable(true);
		};
		const onInstalled = () => {
			installPrompt.current = null;
			setInstallAvailable(false);
			setAnnouncement("Ancharr is installed.");
		};
		const onOffline = () => {
			setOnline(false);
			setAnnouncement("You are offline. Live hub data is unavailable.");
		};
		const onOnline = () => {
			setOnline(true);
			setAnnouncement("Connection restored.");
		};

		setOnline(navigator.onLine);
		if (!navigator.onLine) onOffline();
		window.addEventListener("beforeinstallprompt", onInstallPrompt);
		window.addEventListener("appinstalled", onInstalled);
		window.addEventListener("offline", onOffline);
		window.addEventListener("online", onOnline);
		return () => {
			window.removeEventListener("beforeinstallprompt", onInstallPrompt);
			window.removeEventListener("appinstalled", onInstalled);
			window.removeEventListener("offline", onOffline);
			window.removeEventListener("online", onOnline);
		};
	}, []);

	useEffect(() => {
		if (!import.meta.env.PROD || !("serviceWorker" in navigator)) return;

		let disposed = false;
		let registration: ServiceWorkerRegistration | undefined;
		let installingWorker: ServiceWorker | null = null;

		const onWorkerStateChange = () => {
			if (
				!disposed &&
				installingWorker?.state === "installed" &&
				navigator.serviceWorker.controller
			) {
				setUpdateReady(true);
				setAnnouncement(
					"An Ancharr update is ready. Close all Ancharr tabs to finish updating.",
				);
			}
		};
		const onUpdateFound = () => {
			installingWorker?.removeEventListener("statechange", onWorkerStateChange);
			installingWorker = registration?.installing ?? null;
			installingWorker?.addEventListener("statechange", onWorkerStateChange);
		};
		const register = () => {
			navigator.serviceWorker
				.register("/sw.js", { scope: "/" })
				.then((value) => {
					if (disposed) return;
					registration = value;
					if (value.waiting && navigator.serviceWorker.controller) {
						setUpdateReady(true);
						setAnnouncement(
							"An Ancharr update is ready. Close all Ancharr tabs to finish updating.",
						);
					}
					value.addEventListener("updatefound", onUpdateFound);
				})
				.catch(() => undefined);
		};

		if (document.readyState === "complete") register();
		else window.addEventListener("load", register, { once: true });

		return () => {
			disposed = true;
			window.removeEventListener("load", register);
			registration?.removeEventListener("updatefound", onUpdateFound);
			installingWorker?.removeEventListener("statechange", onWorkerStateChange);
		};
	}, []);

	async function requestInstall() {
		const prompt = installPrompt.current;
		if (!prompt) return;

		setInstalling(true);
		try {
			await prompt.prompt();
		} catch {
			setAnnouncement("Installation is unavailable in this browser.");
		} finally {
			installPrompt.current = null;
			setInstallAvailable(false);
			setInstalling(false);
		}
	}

	const showPanel = !online || updateReady || installAvailable;

	return (
		<>
			<output className="sr-only" aria-live="polite" aria-atomic="true">
				{announcement}
			</output>
			{showPanel && (
				<aside className="pwa-panel" aria-label="Ancharr app controls">
					{!online && (
						<div className="pwa-item">
							<div className="pwa-copy">
								<strong>Offline</strong>
								<p>Live hub data will resume when you reconnect.</p>
							</div>
						</div>
					)}
					{updateReady && (
						<div className="pwa-item">
							<div className="pwa-copy">
								<strong>Update ready</strong>
								<p>Close all Ancharr tabs to finish updating.</p>
							</div>
							<button type="button" onClick={() => setUpdateReady(false)}>
								Dismiss
							</button>
						</div>
					)}
					{installAvailable && (
						<div className="pwa-item">
							<div className="pwa-copy">
								<strong>Install Ancharr</strong>
								<p>Open your private hub from the home screen.</p>
							</div>
							<div className="pwa-actions">
								<button
									type="button"
									className="pwa-secondary"
									onClick={() => {
										installPrompt.current = null;
										setInstallAvailable(false);
									}}
								>
									Not now
								</button>
								<button
									type="button"
									className="pwa-primary"
									disabled={installing}
									onClick={requestInstall}
								>
									{installing ? "Opening…" : "Install app"}
								</button>
							</div>
						</div>
					)}
				</aside>
			)}
		</>
	);
}
