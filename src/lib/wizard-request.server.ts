import { authorize } from "#/lib/auth.server";
import { readJson } from "#/lib/json.server";
import { setWizardEnabled, wizardEnabled } from "#/lib/setup-wizard.server";

export async function handleWizard(request: Request) {
	const actor = await authorize(request, "admin");
	if (actor instanceof Response) return actor;
	if (request.method === "POST") {
		const body = await readJson(request, 256).catch(() => null);
		if (
			!body ||
			typeof body !== "object" ||
			!("enabled" in body) ||
			typeof body.enabled !== "boolean" ||
			Object.keys(body).length !== 1
		)
			return Response.json(
				{ error: "Expected a wizard setting" },
				{ status: 400 },
			);
		setWizardEnabled(body.enabled);
	}
	return Response.json(
		{ enabled: wizardEnabled() },
		{ headers: { "Cache-Control": "no-store" } },
	);
}
