/** Services known only by a name behind a proxy. Browser-safe. */

interface Recorded {
	ip: string;
	url: string;
	domain?: string | null;
	host?: string | null;
	hostId?: string | null;
}

const hostOf = (url: string): string | null => {
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
};

/** Whether this record is the service at that name. */
export const isNamed = (service: Recorded, name: string): boolean =>
	service.domain?.toLowerCase() === name || hostOf(service.url) === name;

/**
 * Whether a record is a service known only by its name: its address and port are those of the proxy
 * that leads to it, and nobody knows yet which device it runs on. What answers at that port itself
 * is the proxy, so such a record says nothing about it. Once the device is known, the record gets
 * that device with its address and port and is like any other.
 */
export const isBehindProxy = (service: Recorded): boolean =>
	Boolean(service.domain) &&
	!service.host &&
	!service.hostId &&
	hostOf(service.url) === service.domain?.toLowerCase();

/** Where a recorded service answers, as a person would write it. */
export const serviceAddress = (service: Recorded & { port: number }): string =>
	isBehindProxy(service) && service.domain
		? service.domain
		: `${service.ip}:${service.port}`;
