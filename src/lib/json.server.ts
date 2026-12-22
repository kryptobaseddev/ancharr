/** Bound actual bytes even when a client omits Content-Length. */
export async function readJson(
	request: Request,
	maxBytes: number,
): Promise<unknown> {
	const reader = request.body?.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "";
	let bytes = 0;
	try {
		while (reader) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > maxBytes) {
				await reader.cancel();
				break;
			}
			text += decoder.decode(value, { stream: true });
		}
		if (bytes <= maxBytes) return JSON.parse(text + decoder.decode());
	} catch {
		// Report only the failure category. The body may contain credentials.
	}
	const oversized = bytes > maxBytes;
	throw Response.json(
		{ ok: false, error: oversized ? "Request too large" : "Invalid JSON body" },
		{ status: oversized ? 413 : 400, headers: { "Cache-Control": "no-store" } },
	);
}
