import { Input } from "./ui/input";
import { Label } from "./ui/label";

export function SetupApproval({ localSetup }: { localSetup: boolean }) {
	if (localSetup)
		return (
			<p className="auth-hint">
				Local network verified. This account will own the hub.
			</p>
		);
	return (
		<>
			<Label htmlFor="setup-code">One-time owner setup code</Label>
			<Input
				id="setup-code"
				name="setupCode"
				type="password"
				className="h-12"
				autoComplete="one-time-code"
				spellCheck={false}
				maxLength={64}
				aria-describedby="setup-code-hint"
				required
			/>
			<p id="setup-code-hint" className="auth-hint">
				This one-time code is separate from your account password. On the
				server, read the value from the <code>.setup-code</code> file beside the
				database; the startup log shows its path, then paste it here. In Docker,
				run <code>docker exec -it &lt;container&gt; cat /data/.setup-code</code>
			</p>
		</>
	);
}
