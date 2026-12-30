// The fetch guard for URLs a model supplies: HTTP(S) only, no loopback or private addresses, and every redirect hop
// checked again so a public page cannot bounce a request onto the local network or a cloud metadata service. CIDR
// ranges in `allowRanges` (e.g. a TUN/fake-IP proxy's 198.18.0.0/15) are exempt from the private-address checks.
// Adapted from pi-web-access (`ssrf-protection.ts`), MIT, (c) Nico Bailon; rewritten for Pi Roam with static imports.

import { lookup as dnsLookup } from "node:dns/promises";
import net from "node:net";
import { netFetch } from "./net.ts";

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
	/** CIDR ranges exempt from the private-address checks (e.g. a fake-IP proxy's 198.18.0.0/15). */
	allowRanges?: readonly string[];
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

/** A parsed CIDR range: network address bytes (4 or 16) and prefix length. */
export type Cidr = { readonly bytes: Uint8Array; readonly prefix: number };

function parseIPv4Bytes(address: string): Uint8Array | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	const bytes = new Uint8Array(4);
	for (let index = 0; index < 4; index++) {
		const value = Number(parts[index]);
		if (!Number.isInteger(value) || value < 0 || value > 255) return null;
		bytes[index] = value;
	}
	return bytes;
}

function parseIPv6Bytes(address: string): Uint8Array | null {
	const groups = parseIPv6(address);
	if (groups === null) return null;
	const bytes = new Uint8Array(16);
	for (let index = 0; index < 8; index++) {
		bytes[index * 2] = groups[index]! >> 8;
		bytes[index * 2 + 1] = groups[index]! & 0xff;
	}
	return bytes;
}

/** Parses CIDR strings ("198.18.0.0/15", "fd00::/8", or a bare address); throws naming the bad entry. */
export function parseAllowRanges(entries: readonly string[]): Cidr[] {
	const ranges: Cidr[] = [];
	for (const raw of entries) {
		const entry = raw.trim();
		if (entry === "") continue;
		const slash = entry.lastIndexOf("/");
		const address = (slash >= 0 ? entry.slice(0, slash) : entry).trim();
		const prefixText = slash >= 0 ? entry.slice(slash + 1).trim() : undefined;
		if (prefixText !== undefined && !/^\d+$/.test(prefixText)) {
			throw new Error(`Invalid CIDR in ssrfAllowRanges: "${entry}"`);
		}
		const version = net.isIP(address);
		if (version === 4) {
			const bytes = parseIPv4Bytes(address);
			const prefix = prefixText === undefined ? 32 : Number(prefixText);
			if (bytes === null || prefix < 1 || prefix > 32) {
				throw new Error(`Invalid CIDR in ssrfAllowRanges: "${entry}"`);
			}
			ranges.push({ bytes, prefix });
		} else if (version === 6) {
			const bytes = parseIPv6Bytes(address);
			const prefix = prefixText === undefined ? 128 : Number(prefixText);
			if (bytes === null || prefix < 1 || prefix > 128) {
				throw new Error(`Invalid CIDR in ssrfAllowRanges: "${entry}"`);
			}
			ranges.push({ bytes, prefix });
		} else {
			throw new Error(`Invalid CIDR in ssrfAllowRanges: "${entry}"`);
		}
	}
	return ranges;
}

/** Whether `address` falls within any of `ranges` (same address family). */
export function inRanges(address: string, ranges: readonly Cidr[]): boolean {
	if (ranges.length === 0) return false;
	const normalized = normalizeHostname(address);
	const version = net.isIP(normalized);
	const bytes = version === 4 ? parseIPv4Bytes(normalized) : version === 6 ? parseIPv6Bytes(normalized) : null;
	if (bytes === null) return false;
	for (const range of ranges) {
		if (range.bytes.length !== bytes.length) continue;
		const full = range.prefix >> 3;
		const rest = range.prefix & 7;
		let match = true;
		for (let index = 0; index < full; index++) {
			if (bytes[index] !== range.bytes[index]) {
				match = false;
				break;
			}
		}
		if (match && rest > 0) {
			const mask = (0xff << (8 - rest)) & 0xff;
			if ((bytes[full]! & mask) !== (range.bytes[full]! & mask)) match = false;
		}
		if (match) return true;
	}
	return false;
}

/**
 * Checks that `rawUrl` is an HTTP(S) URL whose host is public (or loopback where allowed, or inside `allowRanges`) and
 * answers the parsed URL. Every IP literal and every resolved address is checked; a name that cannot be resolved fails
 * with which name.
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

	const ranges = parseAllowRanges(options.allowRanges ?? []);
	if (net.isIP(hostname) !== 0) {
		if (!inRanges(hostname, ranges)) assertPublicAddress(hostname, hostname, options.allowLoopback === true);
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
	for (const { address } of addresses) {
		if (!inRanges(address, ranges)) assertPublicAddress(address, hostname, options.allowLoopback === true);
	}
	return url;
}

/**
 * Fetches `url` after `validateRemoteUrl`, following redirects by hand so each hop's target is checked too: a public
 * page that redirects to the local network or cloud metadata is refused. Non-redirect responses come back as they
 * are (including 4xx and 5xx; the caller reports them). Goes through the configured proxy when one is set.
 */
export async function fetchRemoteUrl(
	url: string | URL,
	init: RequestInit = {},
	options: FetchGuardOptions = {},
): Promise<Response> {
	const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
	let current = await validateRemoteUrl(url, options);
	let requestInit = init;

	for (let redirects = 0; redirects <= maxRedirects; redirects++) {
		options.signal?.throwIfAborted();
		const response = await netFetch(current, {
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
			...(options.allowRanges === undefined ? {} : { allowRanges: options.allowRanges }),
		});
		if (
			response.status === 303 ||
			((response.status === 301 || response.status === 302) && requestInit.method?.toUpperCase() === "POST")
		) {
			const { body: _body, ...rest } = requestInit;
			requestInit = { ...rest, method: "GET" };
		}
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
