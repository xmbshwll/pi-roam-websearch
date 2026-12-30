// The SSRF guard: only public HTTP(S) URLs are fetched, DNS answers are checked, and every redirect hop is checked
// again so a public page cannot bounce a request onto the local network or a cloud metadata service.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assertPublicAddress,
	fetchRemoteUrl,
	isBlockedIPv4,
	isBlockedIPv6,
	type Lookup,
	validateRemoteUrl,
} from "../ssrf.ts";

const PUBLIC: Lookup = async () => [{ address: "93.184.216.34", family: 4 }];

describe("validateRemoteUrl", () => {
	it("admits a public http(s) URL by IP literal or by a public DNS answer", async () => {
		assert.equal((await validateRemoteUrl("https://93.184.216.34/path")).hostname, "93.184.216.34");
		const url = await validateRemoteUrl("https://example.com/page", { lookup: PUBLIC });
		assert.equal(url.href, "https://example.com/page");
	});

	it("refuses schemes other than http and https, and text that is not a URL", async () => {
		await assert.rejects(validateRemoteUrl("ftp://example.com/"), /Only HTTP and HTTPS URLs/);
		await assert.rejects(validateRemoteUrl("file:///etc/passwd"), /Only HTTP and HTTPS URLs/);
		await assert.rejects(validateRemoteUrl("not a url"), /Invalid URL/);
	});

	it("refuses localhost names and private, loopback and metadata addresses", async () => {
		for (const raw of [
			"http://localhost/",
			"http://app.localhost/",
			"http://127.0.0.1/",
			"http://10.0.0.1/",
			"http://172.16.0.5/",
			"http://192.168.1.1/",
			"http://169.254.169.254/latest/meta-data/",
			"http://[::1]/",
			"http://[fd00::1]/",
			"http://[fe80::1]/",
			"http://100.64.0.1/",
		]) {
			await assert.rejects(validateRemoteUrl(raw), /Blocked internal/, raw);
		}
	});

	it("refuses a hostname that resolves to a private address", async () => {
		const privateLookup: Lookup = async () => [{ address: "192.168.1.5", family: 4 }];
		await assert.rejects(
			validateRemoteUrl("https://internal.example/", { lookup: privateLookup }),
			/Blocked internal address for internal\.example: 192\.168\.1\.5/,
		);
	});

	it("refuses a hostname when any of its addresses is private", async () => {
		const mixed: Lookup = async () => [
			{ address: "93.184.216.34", family: 4 },
			{ address: "10.1.2.3", family: 4 },
		];
		await assert.rejects(validateRemoteUrl("https://mixed.example/", { lookup: mixed }), /Blocked internal address/);
	});

	it("allows loopback only when asked to, for a person-configured provider endpoint", async () => {
		assert.equal((await validateRemoteUrl("http://127.0.0.1:8080/search", { allowLoopback: true })).port, "8080");
		assert.equal((await validateRemoteUrl("http://localhost:8888/", { allowLoopback: true })).hostname, "localhost");
	});

	it("reports a name whose DNS lookup fails", async () => {
		const failing: Lookup = async () => {
			throw new Error("ENOTFOUND");
		};
		await assert.rejects(
			validateRemoteUrl("https://nope.invalid/", { lookup: failing }),
			/Failed to resolve nope\.invalid: ENOTFOUND/,
		);
	});
});

describe("address classification", () => {
	it("blocks private IPv4 ranges and admits public ones", () => {
		for (const address of [
			"0.1.2.3",
			"10.0.0.1",
			"127.0.0.1",
			"100.64.0.1",
			"169.254.1.1",
			"172.31.255.255",
			"192.168.0.1",
			"224.0.0.1",
			"255.255.255.255",
		]) {
			assert.equal(isBlockedIPv4(address), true, address);
		}
		for (const address of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "100.63.255.255"]) {
			assert.equal(isBlockedIPv4(address), false, address);
		}
	});

	it("blocks private IPv6 forms, including IPv4-mapped private addresses", () => {
		for (const address of [
			"::",
			"::1",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"::ffff:10.0.0.1",
			"::ffff:127.0.0.1",
		]) {
			assert.equal(isBlockedIPv6(address), true, address);
		}
		for (const address of ["2606:2800:220:1:248:1893:25c8:1946", "::ffff:93.184.216.34"]) {
			assert.equal(isBlockedIPv6(address), false, address);
		}
	});

	it("assertPublicAddress names the host and the address it refused", () => {
		assert.throws(
			() => assertPublicAddress("10.0.0.7", "hidden.example"),
			/Blocked internal address for hidden\.example: 10\.0\.0\.7/,
		);
	});
});

describe("fetchRemoteUrl", () => {
	it("follows a redirect to a public URL, checking the next hop, and returns the final response", async () => {
		const original = globalThis.fetch;
		const calls: string[] = [];
		globalThis.fetch = (async (input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			calls.push(url);
			if (url === "https://example.com/start") {
				return new Response(null, { status: 302, headers: { location: "https://example.com/final" } });
			}
			return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
		}) as typeof fetch;
		try {
			const response = await fetchRemoteUrl("https://example.com/start", {}, { lookup: PUBLIC });
			assert.equal(response.status, 200);
			assert.equal(await response.text(), "ok");
			assert.deepEqual(calls, ["https://example.com/start", "https://example.com/final"]);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("refuses a redirect whose target is a private address or localhost", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(null, {
				status: 302,
				headers: { location: "http://169.254.169.254/latest/meta-data/" },
			})) as typeof fetch;
		try {
			await assert.rejects(
				fetchRemoteUrl("https://example.com/start", {}, { lookup: PUBLIC }),
				/Blocked internal address for 169\.254\.169\.254/,
			);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("refuses a redirect back to loopback even when the first URL was an allowed loopback endpoint", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(null, { status: 302, headers: { location: "http://localhost/secret" } })) as typeof fetch;
		try {
			await assert.rejects(
				fetchRemoteUrl("http://127.0.0.1:8080/search", {}, { allowLoopback: true }),
				/Blocked internal hostname: localhost/,
			);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("refuses after too many redirects", async () => {
		const original = globalThis.fetch;
		let hop = 0;
		globalThis.fetch = (async () => {
			hop++;
			return new Response(null, { status: 302, headers: { location: `https://example.com/hop${hop}` } });
		}) as typeof fetch;
		try {
			await assert.rejects(
				fetchRemoteUrl("https://example.com/start", {}, { lookup: PUBLIC, maxRedirects: 3 }),
				/Too many redirects/,
			);
		} finally {
			globalThis.fetch = original;
		}
	});
});
