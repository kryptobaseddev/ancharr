import QRCode from "qrcode";
import { expect, it } from "vitest";
import { authenticatorSecret } from "./account-settings";

it("keeps authenticator enrollment local and retains a manual fallback", async () => {
	const uri =
		"otpauth://totp/Ancharr:owner%40example.test?secret=SYNTHETIC2FAKEY&issuer=Ancharr";
	expect(authenticatorSecret(uri)).toBe("SYNTHETIC2FAKEY");
	expect(authenticatorSecret("manual-setup-key")).toBe("manual-setup-key");
	const image = await QRCode.toDataURL(uri, {
		errorCorrectionLevel: "M",
		margin: 2,
		width: 224,
	});
	expect(image).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/);
});
