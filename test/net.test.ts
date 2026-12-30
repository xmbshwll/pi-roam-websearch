// Network settings: SSRF allow ranges (CIDR parsing and exemption from the private-address guard), proxy URL
// validation, and the proxied transport (curl) being used when a proxy is configured.

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { configureGeminiGateway, geminiGenerate } from "../gemini-api.ts";
import { configureNet, isCloudflareGatewayUrl, netConfig, netFetch, rewriteUrl, validProxyUrl } from "../net.ts";
import { inRanges, parseAllowRanges, validateRemoteUrl } from "../ssrf.ts";
import { json, withFetch } from "./fetch-stub.ts";

afterEach(() => {
	configureNet({ proxy: "", allowRanges: [], baseUrls: {} });
	configureGeminiGateway(undefined);
});

describe("SSRF allow ranges", () => {
	it("parses IPv4 and IPv6 CIDRs and matches addresses inside them", () => {
		const ranges = parseAllowRanges(["198.18.0.0/15", "fd00::/8", "1.2.3.4"]);
		assert.equal(ranges.length, 3);
		assert.equal(inRanges("198.18.1.2", ranges), true);
		assert.equal(inRanges("198.19.255.255", ranges), true);
		assert.equal(inRanges("198.20.0.0", ranges), false);
		assert.equal(inRanges("fd12:3456::1", ranges), true);
		assert.equal(inRanges("1.2.3.4", ranges), true);
		assert.equal(inRanges("1.2.3.5", ranges), false);
	});

	it("refuses malformed CIDR entries naming the entry", () => {
		assert.throws(() => parseAllowRanges(["198.18.0.0/33"]), /Invalid CIDR in ssrfAllowRanges: "198\.18\.0\.0\/33"/);
		assert.throws(() => parseAllowRanges(["not-an-ip"]), /Invalid CIDR/);
		assert.throws(() => parseAllowRanges(["10.0.0.0/"]), /Invalid CIDR/);
	});

	it("exempts allowed ranges from the private-address guard, while other private addresses stay blocked", async () => {
		assert.equal(
			(await validateRemoteUrl("http://198.18.1.2/", { allowRanges: ["198.18.0.0/15"] })).hostname,
			"198.18.1.2",
		);
		await assert.rejects(
			validateRemoteUrl("http://10.0.0.1/", { allowRanges: ["198.18.0.0/15"] }),
			/Blocked internal address/,
		);
		const privateDns = async () => [{ address: "10.1.2.3", family: 4 as const }];
		assert.equal(
			(await validateRemoteUrl("https://example.com/", { lookup: privateDns, allowRanges: ["10.0.0.0/8"] }))
				.hostname,
			"example.com",
		);
		await assert.rejects(
			validateRemoteUrl("https://example.com/", { lookup: privateDns }),
			/Blocked internal address/,
		);
	});
});

describe("proxy setting", () => {
	it("accepts blank, http and https proxy URLs; refuses others", () => {
		assert.equal(validProxyUrl(""), true);
		assert.equal(validProxyUrl("http://127.0.0.1:7890"), true);
		assert.equal(validProxyUrl("https://proxy.example:8443"), true);
		assert.equal(validProxyUrl("socks5://127.0.0.1:7890"), false);
		assert.equal(validProxyUrl("not a url"), false);
	});

	it("sends requests through curl when a proxy is configured, and fails with curl's error for a dead proxy", async () => {
		configureNet({ proxy: "http://127.0.0.1:9", allowRanges: ["198.18.0.0/15"] });
		assert.deepEqual(netConfig(), { proxy: "http://127.0.0.1:9", allowRanges: ["198.18.0.0/15"], baseUrls: {} });
		await assert.rejects(
			netFetch("http://example.com/", { signal: AbortSignal.timeout(10_000) }),
			/curl failed with code/,
		);
		configureNet({ proxy: "" });
		await withFetch(
			() => new Response("ok", { status: 200 }),
			async () => {
				const response = await netFetch("http://example.com/");
				assert.equal(await response.text(), "ok");
			},
		);
	});

	it("rewrites provider URLs through configured base URLs and authenticates a Cloudflare AI Gateway Gemini call", async () => {
		const gatewayBase = "https://gateway.ai.cloudflare.com/v1/acct/gw/google-ai-studio";
		configureNet({ baseUrls: { gemini: gatewayBase } });
		assert.equal(
			rewriteUrl("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent"),
			`${gatewayBase}/v1beta/models/gemini-3.6-flash:generateContent`,
		);
		assert.equal(rewriteUrl("https://api.example.com/v1"), "https://api.example.com/v1");
		assert.equal(
			isCloudflareGatewayUrl("https://generativelanguage.googleapis.com/v1beta/models/x:generateContent"),
			true,
		);
		configureGeminiGateway("cf-token");
		await withFetch(
			(call) => {
				assert.equal(call.url, `${gatewayBase}/v1beta/models/gemini-3.6-flash:generateContent`);
				assert.equal(call.headers.get("cf-aig-authorization"), "Bearer cf-token");
				assert.equal(call.headers.get("x-goog-api-key"), null);
				return json({ candidates: [{ content: { parts: [{ text: "gateway answer" }] } }] });
			},
			async () => {
				const data = await geminiGenerate({
					body: { contents: [{ role: "user", parts: [{ text: "q" }] }] },
				});
				assert.match(JSON.stringify(data), /gateway answer/);
			},
		);
	});
});
