import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import {
	nodeTransport,
	spkiSha256,
	wallClockDeadline,
} from "./transport.server";

const signal = new AbortController().signal;

it("refuses anything but a private IPv4 literal before opening a socket", async () => {
	for (const ip of [
		"8.8.8.8",
		"127.0.0.1",
		"localhost",
		"192.168.1.010",
		"::1",
	]) {
		expect(() => nodeTransport.connect(ip, 80, 10, signal)).toThrow(
			/non-private/,
		);
		expect(() =>
			nodeTransport.http({
				scheme: "http",
				ip,
				port: 80,
				path: "/",
				timeoutMs: 10,
				maxBytes: 10,
				signal,
			}),
		).toThrow(/non-private/);
		expect(() => nodeTransport.reverseDns(ip, signal)).toThrow(/non-private/);
	}
});

// A P-256 test certificate made for this test (CN nas.home.arpa); the hash is
// openssl x509 -pubkey | openssl pkey -pubin -outform der | sha256.
const ecCert = `-----BEGIN CERTIFICATE-----
MIIBYzCCAQqgAwIBAgIUWYBeewojvfh/Y2g2ugY/sPojwcEwCgYIKoZIzj0EAwIw
GDEWMBQGA1UEAwwNbmFzLmhvbWUuYXJwYTAeFw0yNjEyMjQxMzI0MTVaFw0zNjEy
MjExMzI0MTVaMBgxFjAUBgNVBAMMDW5hcy5ob21lLmFycGEwWTATBgcqhkjOPQIB
BggqhkjOPQMBBwNCAAT0gqTPpCj3Gak95G48ZE8tUEIFv7MkfSlhi1H1SXbDbWn6
jKTUFka9eXkrSpSi5/Nr+VUA2pzzox76/JRDy+CXozIwMDAdBgNVHQ4EFgQUCuYB
RLH8Q0LsSF0O0fs060+wzugwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNH
ADBEAiB5oQ8nOhbj4o8QSA3VBJtUsRtngp9F3PbVjXzheQLD2gIgEDqtlnFBOIAH
ZadtB+9oyHEexava8lhudok3394E7Kc=
-----END CERTIFICATE-----`;

it("hashes the SPKI of an EC certificate, not the raw EC point", () => {
	const raw = new X509Certificate(ecCert).raw;
	expect(spkiSha256(raw)).toBe(
		"045d260a31bc2bade535ef2b5052981ac1d7fd5c87cdec0519b26066ca351309",
	);
});

it("ends a request at its wall-clock deadline however slowly it drips, and not after it closed", () => {
	vi.useFakeTimers();
	try {
		const request = () =>
			Object.assign(new EventEmitter(), { destroy: vi.fn() });
		const slow = request();
		wallClockDeadline(slow, 100);
		vi.advanceTimersByTime(99);
		expect(slow.destroy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(slow.destroy).toHaveBeenCalledWith(new Error("timeout"));
		const done = request();
		wallClockDeadline(done, 100);
		done.emit("close");
		vi.advanceTimersByTime(1_000);
		expect(done.destroy).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});
