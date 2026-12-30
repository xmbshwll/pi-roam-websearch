// The fetch guard for URLs a model supplies: HTTP(S) only, no loopback or private addresses, and every redirect hop
// checked again so a public page cannot bounce a request onto the local network or a cloud metadata service.
// Adapted from pi-web-access (`ssrf-protection.ts`), MIT, (c) Nico Bailon; rewritten for Pi Roam with static imports.

import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";

/** One resolved address; the shape `fetchRemoteUrl`'s injectable lookup answers (tests replace DNS with this). */
export type LookupAddress = { address: string; family: number };

/** A DNS lookup, by default the system's. */
export type Lookup = (hostname: string) => Promise<LookupAddress[]>;

/** What `validateRemoteUrl` and `fetchRemoteUrl` take besides the URL. */
export type FetchGuardOptions = {
	/** Permit a loopback URL: only for a provider endpoint a person configured (a SearXNG base URL). */
	allowLoopback?: boolean;
	/** Replace DNS resolution (tests). */
	lookup?: Lookup;
	/** Redirect hops allowed before the fetch fails; 5 by default. */
	maxRedirects?: number;
	/** Abort signal of the caller. */
	signal?: AbortSignal;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;

async function defaultLookup(hostname: string): Promise<LookupAddress[]> {
	return dnsLookup(hostname, { all: true, verbatim: true });
}

function normalizeHostname(hostname: string): string {
	return hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
}

/**
 * Checks that `rawUrl` is an HTTP(S) URL whose host is public (or loopback where allowed) and answers the parsed URL.
 * Every IP literal and every resolved address is checked; a name that cannot be resolved fails with which name.
 */
export async function validateRemoteUrl(rawUrl: string | URL, options: FetchGuardOptions = {}): Promise<URL> {
	let url: URL;
	try {
		url = rawUrl instanceof URL ? rawUrl : new URL(rawUrl);
	} catch {
		throw new Error(`Invalid URL: ${String(rawUrl).slice(0, 200)}`);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("Only HTTP and HTTPS URLs can be fetched");
	}
	const hostname = normalizeHostname(url.hostname);
	if (!hostname) throw new Error("URL must include a hostname");
	if (hostname === "localhost") {
		if (options.allowLoopback === true) return url;
		throw new Error(`Blocked internal hostname: ${hostname}`);
	}
	if (hostname.endsWith(".localhost")) throw new Error(`Blocked internal hostname: ${hostname}`);

	if (net.isIP(hostname) !== 0) {
		assertPublicAddress(hostname, hostname, options.allowLoopback === true);
		return url;
	}

	let addresses: LookupAddress[];
	try {
		addresses = await (options.lookup ?? defaultLookup)(hostname);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`Failed to resolve ${hostname}: ${message}`);
	}
	if (addresses.length === 0) throw new Error(`Failed to resolve ${hostname}: no addresses returned`);
	for (const { address } of addresses) assertPublicAddress(address, hostname, options.allowLoopback === true);
	return url;
}

/**
 * Fetches `url` after `validateRemoteUrl`, following redirects by hand so each hop's target is checked too: a public
 * page that redirects to the local network or cloud metadata is refused. Non-redirect responses come back as they
 * are (including 4xx and 5xx; the caller reports them).
 */
export async function fetchRemoteUrl(
	url: string | URL,
	init: RequestInit = {},
	options: FetchGuardOptions = {},
): Promise<Response> {
	const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
	let current = await validateRemoteUrl(url, options);
	const abort = () => {
		options.signal?.throwIfAborted();
	};
	let requestInit = init;

	for (let redirects = 0; redirects <= maxRedirects; redirects++) {
		abort();
		const response = await fetch(current, {
			...requestInit,
			redirect: "manual",
			...(options.signal === undefined ? {} : { signal: options.signal }),
		});
		if (!REDIRECT_STATUSES.has(response.status)) return response;

		const location = response.headers.get("location");
		if (!location) return response;
		if (redirects === maxRedirects) throw new Error(`Too many redirects fetching ${current.toString()}`);

		const next = new URL(location, current);
		// Loopback is never allowed on a redirect hop: a permitted base URL must not pivot elsewhere.
		current = await validateRemoteUrl(next, {
			...(options.lookup === undefined ? {} : { lookup: options.lookup }),
		});
		if (
			response.status === 303 ||
			((response.status === 301 || response.status === 302) && requestInit.method?.toUpperCase() === "POST")
		) {
			const { body: _body, ...rest } = requestInit;
			requestInit = { ...rest, method: "GET" };
		}
		// The body of the redirect is not needed.
		await response.body?.cancel().catch(() => undefined);
	}

	throw new Error(`Too many redirects fetching ${current.toString()}`);
}

/** Throws when `address` is not a public unicast address; `loopback` admits loopback for configured endpoints. */
export function assertPublicAddress(address: string, hostname: string, loopback = false): void {
	const normalized = normalizeHostname(address);
	const version = net.isIP(normalized);
	if (version === 0) throw new Error(`Resolved non-IP address for ${hostname}: ${address}`);
	if (loopback && isLoopback(normalized, version)) return;
	if (version === 4 && isBlockedIPv4(normalized)) {
		throw new Error(`Blocked internal address for ${hostname}: ${normalized}`);
	}
	if (version === 6 && isBlockedIPv6(normalized)) {
		throw new Error(`Blocked internal address for ${hostname}: ${normalized}`);
	}
}

function isLoopback(address: string, version: number): boolean {
	if (version === 4) return address.startsWith("127.");
	const groups = parseIPv6(address);
	if (!groups) return false;
	return groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
}

/** Whether `address` is a private, loopback, link-local, unspecified, carrier-grade NAT or multicast IPv4 address. */
export function isBlockedIPv4(address: string): boolean {
	const parts = address.split(".").map(Number);
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
	const [a, b] = parts;
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		a >= 224
	);
}

/** Whether `address` is a private, loopback, link-local, unspecified or IPv4-mapped private IPv6 address. */
export function isBlockedIPv6(address: string): boolean {
	const groups = parseIPv6(address);
	if (!groups) return true;
	const first = groups[0];
	if (groups.every((group) => group === 0)) return true;
	if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
	if ((first & 0xfe00) === 0xfc00) return true;
	if ((first & 0xffc0) === 0xfe80) return true;
	const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
	if (mapped) {
		const ipv4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
		return isBlockedIPv4(ipv4);
	}
	return false;
}

function parseIPv6(address: string): number[] | null {
	if (address.includes(".")) {
		const lastColon = address.lastIndexOf(":");
		const ipv4 = address.slice(lastColon + 1);
		if (net.isIP(ipv4) !== 4) return null;
		const octets = ipv4.split(".").map(Number);
		address = `${address.slice(0, lastColon)}:${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
	}
	const pieces = address.split("::");
	if (pieces.length > 2) return null;
	const left = pieces[0] ? pieces[0].split(":") : [];
	const right = pieces.length === 2 && pieces[1] ? pieces[1].split(":") : [];
	const missing = 8 - left.length - right.length;
	if (pieces.length === 1 && missing !== 0) return null;
	if (pieces.length === 2 && missing < 0) return null;
	const groups = [...left, ...Array(missing).fill("0"), ...right].map((part) => {
		if (!/^[0-9a-f]{1,4}$/i.test(part)) return -1;
		return Number.parseInt(part, 16);
	});
	return groups.length === 8 && groups.every((group) => group >= 0 && group <= 0xffff) ? groups : null;
}
