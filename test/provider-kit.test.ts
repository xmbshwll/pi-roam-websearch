// The shared provider helpers: result counts, domain filters and site terms, HTML stripping, recency cutoffs, the
// concurrency limiter and the fetch wrapper's error messages (with credentials redacted).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	domainFilters,
	fetchJson,
	mapLimit,
	matchesDomainFilters,
	normalizeDomain,
	normalizeResultCount,
	recencyCutoff,
	redact,
	resultsAsAnswer,
	stripHtml,
	withSiteTerms,
} from "../provider-kit.ts";

describe("result counts", () => {
	it("defaults to 5, clamps to 1..20 and floors fractions", () => {
		assert.equal(normalizeResultCount(undefined), 5);
		assert.equal(normalizeResultCount(Number.NaN), 5);
		assert.equal(normalizeResultCount(0), 1);
		assert.equal(normalizeResultCount(3.9), 3);
		assert.equal(normalizeResultCount(99), 20);
	});
});

describe("domain filters", () => {
	it("normalizes hosts from URLs, paths, ports and leading dots", () => {
		assert.equal(normalizeDomain("https://Docs.Example.com/path?q=1"), "docs.example.com");
		assert.equal(normalizeDomain("example.com:8080/path"), "example.com");
		assert.equal(normalizeDomain(".example.com."), "example.com");
		assert.equal(normalizeDomain("-Example.com"), "example.com");
		assert.equal(normalizeDomain("not a domain"), null);
		assert.equal(normalizeDomain(""), null);
	});

	it("splits includes and excludes and matches subdomains", () => {
		const filters = domainFilters(["github.com", "-ads.example.com", "docs.python.org", "github.com"]);
		assert.deepEqual(filters, { allowed: ["github.com", "docs.python.org"], blocked: ["ads.example.com"] });
		assert.equal(matchesDomainFilters("https://api.github.com/repos", filters), true);
		assert.equal(matchesDomainFilters("https://ads.example.com/banner", filters), false);
		assert.equal(matchesDomainFilters("https://example.org/", filters), false);
		assert.equal(matchesDomainFilters("not a url", filters), false);
		assert.equal(matchesDomainFilters("https://anything.example/", domainFilters([])), true);
	});

	it("adds site: and -site: terms for the query", () => {
		assert.equal(
			withSiteTerms("pi roam plugins", domainFilters(["github.com", "docs.pi.dev", "-pinterest.com"])),
			"pi roam plugins site:github.com OR site:docs.pi.dev -site:pinterest.com",
		);
		assert.equal(withSiteTerms("plain", domainFilters(undefined)), "plain");
	});
});

describe("HTML stripping", () => {
	it("removes tags and decodes named and numeric entities, collapsing whitespace", () => {
		assert.equal(stripHtml("<strong>Pi</strong> &amp; Roam &#8212; &quot;fast&quot;"), 'Pi & Roam — "fast"');
		assert.equal(stripHtml("a&nbsp;&nbsp;b\n c"), "a b c");
		assert.equal(stripHtml("&unknown; stays"), "&unknown; stays");
	});
});

describe("recency cutoffs", () => {
	it("reaches 1, 7, 30 and 365 days back from now", () => {
		const now = Date.UTC(2026, 0, 31);
		assert.equal(now - recencyCutoff("day", now), 86_400_000);
		assert.equal(now - recencyCutoff("week", now), 7 * 86_400_000);
		assert.equal(now - recencyCutoff("month", now), 30 * 86_400_000);
		assert.equal(now - recencyCutoff("year", now), 365 * 86_400_000);
	});
});

describe("text helpers", () => {
	it("formats results as an answer with the source line, omitting an empty snippet", () => {
		assert.equal(
			resultsAsAnswer([
				{ title: "A", url: "https://a.example", snippet: "first" },
				{ title: "B", url: "https://b.example", snippet: "" },
			]),
			"first\nSource: A (https://a.example)\n\nSource: B (https://b.example)",
		);
	});

	it("redacts a saved secret from text, keeping short strings untouched", () => {
		assert.equal(redact("bad key sk-123456 rejected", "sk-123456"), "bad key [redacted] rejected");
		assert.equal(redact("abc", "ab"), "abc");
		assert.equal(redact("abc", undefined), "abc");
	});
});

describe("mapLimit", () => {
	it("keeps the order of results and never exceeds the limit of calls in flight", async () => {
		let active = 0;
		let peak = 0;
		const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (item) => {
			active++;
			peak = Math.max(peak, active);
			await new Promise((resolve) => setTimeout(resolve, item % 2 === 0 ? 5 : 1));
			active--;
			return item * 10;
		});
		assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
		assert.equal(peak <= 2, true);
	});
});

describe("fetchJson", () => {
	it("answers parsed JSON and the status", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response('{"ok":true}', { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch;
		try {
			const answer = await fetchJson("https://api.example/x", { method: "POST" }, { label: "Example" });
			assert.deepEqual(answer, { status: 200, data: { ok: true } });
		} finally {
			globalThis.fetch = original;
		}
	});

	it("names the provider and status on an error answer, with the key redacted from the body", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response("bad key sk-secret-12345", { status: 401, statusText: "Unauthorized" })) as typeof fetch;
		try {
			await assert.rejects(
				fetchJson("https://api.example/x", {}, { label: "Brave Search", secret: "sk-secret-12345" }),
				(error: Error) =>
					error.message === "Brave Search error 401: bad key [redacted]" &&
					!error.message.includes("sk-secret-12345"),
			);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("reports invalid JSON as the provider's bad answer", async () => {
		const original = globalThis.fetch;
		globalThis.fetch = (async () => new Response("<html>oops</html>", { status: 200 })) as typeof fetch;
		try {
			await assert.rejects(
				fetchJson("https://api.example/x", {}, { label: "Tavily" }),
				/Tavily returned invalid JSON/,
			);
		} finally {
			globalThis.fetch = original;
		}
	});
});
