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
			<Label htmlFor="setup-code">Server setup code</Label>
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
				Outside local setup, only someone with server access can claim the hub.
				In the container terminal, run <code>cat /data/.setup-code</code> and
				paste the result here.
			</p>
		</>
	);
}
