// Each search provider against a stubbed network: the request it sends (headers, body, filters mapped to that
// provider's parameters) and the results it maps back, with failures named and API keys redacted.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { searchBrave } from "../provider-brave.ts";
import { searchDuckDuckGo } from "../provider-duckduckgo.ts";
import { ExaMcpRateLimitError, searchExa } from "../provider-exa.ts";
import { searchFirecrawl } from "../provider-firecrawl.ts";
import { searchJina } from "../provider-jina.ts";
import { searchPerplexity } from "../provider-perplexity.ts";
import { normalizeSearxngUrl, searchSearxng } from "../provider-searxng.ts";
import { searchTavily } from "../provider-tavily.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

const options = { numResults: 5 };

describe("Brave Search", () => {
	it("sends the key, site terms and freshness, and maps results with entities stripped and filters applied", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.method, "GET");
				assert.equal(call.headers.get("x-subscription-token"), "brave-key");
				const url = new URL(call.url);
				assert.equal(url.origin + url.pathname, "https://api.search.brave.com/res/v1/web/search");
				assert.equal(url.searchParams.get("q"), "pi roam site:github.com");
				assert.equal(url.searchParams.get("freshness"), "pw");
				return json({
					web: {
						results: [
							{
								title: "<strong>Pi</strong> &amp; Roam",
								url: "https://github.com/pi/roam",
								description: "An <b>agent</b> OS",
							},
							{ title: "Other", url: "https://elsewhere.example/", description: "dropped" },
						],
					},
				});
			},
			async (calls) => {
				const answer = await searchBrave(
					"pi roam",
					{ numResults: 5, recencyFilter: "week", domainFilter: ["github.com"] },
					"brave-key",
				);
				assert.equal(calls.length, 1);
				assert.deepEqual(answer.results, [
					{ title: "Pi & Roam", url: "https://github.com/pi/roam", snippet: "An agent OS" },
				]);
			},
		);
	});

	it("does not leak the key in an error message", async () => {
		await withFetch(
			() => text("rejected token brave-secret-999", 401),
			async () => {
				await assert.rejects(searchBrave("x", options, "brave-secret-999"), (error: Error) => {
					return (
						error.message === "Brave Search error 401: rejected token [redacted]" &&
						!error.message.includes("brave-secret-999")
					);
				});
			},
		);
	});
});

describe("Tavily", () => {
	it("posts a basic retrieval-only search with the bearer key and maps results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.tavily.com/search");
				assert.equal(call.headers.get("authorization"), "Bearer tavily-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "pi roam");
				assert.equal(body.max_results, 3);
				assert.equal(body.include_answer, false);
				assert.equal(body.time_range, "month");
				assert.deepEqual(body.include_domains, ["pi.dev"]);
				assert.deepEqual(body.exclude_domains, ["spam.example"]);
				return json({
					results: [
						{ title: "Pi Roam", url: "https://pi.dev/roam", content: "The  agentic\nOS" },
						{ title: "Second", url: "https://pi.dev/docs", content: "Docs" },
					],
				});
			},
			async () => {
				const answer = await searchTavily(
					"pi roam",
					{ numResults: 3, recencyFilter: "month", domainFilter: ["pi.dev", "-spam.example"] },
					"tavily-key",
				);
				assert.deepEqual(answer.results, [
					{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "The agentic OS" },
					{ title: "Second", url: "https://pi.dev/docs", snippet: "Docs" },
				]);
			},
		);
	});
});

describe("Perplexity", () => {
	it("posts its search parameters and maps ranked pages", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.perplexity.ai/search");
				assert.equal(call.headers.get("authorization"), "Bearer pplx-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "pi roam");
				assert.equal(body.max_results, 2);
				assert.equal(body.search_recency_filter, "day");
				assert.deepEqual(body.search_domain_filter, ["-bad.example"]);
				return json({
					results: [{ title: "A", url: "https://a.example", snippet: "one" }, { url: "https://b.example" }],
				});
			},
			async () => {
				const answer = await searchPerplexity(
					"pi roam",
					{ numResults: 2, recencyFilter: "day", domainFilter: ["-bad.example"] },
					"pplx-key",
				);
				assert.deepEqual(answer.results, [
					{ title: "A", url: "https://a.example", snippet: "one" },
					{ title: "Source 2", url: "https://b.example", snippet: "" },
				]);
			},
		);
	});
});

describe("Jina Search", () => {
	it("puts the query in the path with exclusions and recency, sites as parameters, and maps its envelope", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				assert.equal(url.origin, "https://s.jina.ai");
				assert.equal(
					decodeURIComponent(url.pathname.slice(1)),
					"pi roam -site:bad.example published in the past week",
				);
				assert.equal(url.searchParams.get("count"), "4");
				assert.deepEqual(url.searchParams.getAll("site"), ["pi.dev"]);
				assert.equal(call.headers.get("authorization"), "Bearer jina-key");
				return json({
					code: 200,
					data: [
						{ title: "Pi Roam", url: "https://pi.dev/roam", description: "Agentic OS" },
						{ title: "Bad", url: "https://bad.example/x", description: "filtered" },
					],
				});
			},
			async () => {
				const answer = await searchJina(
					"pi roam",
					{ numResults: 4, recencyFilter: "week", domainFilter: ["pi.dev", "-bad.example"] },
					"jina-key",
				);
				assert.deepEqual(answer.results, [{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Agentic OS" }]);
			},
		);
	});
});

describe("Firecrawl", () => {
	it("posts a web search with domains and recency and maps its envelope", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.firecrawl.dev/v2/search");
				assert.equal(call.headers.get("authorization"), "Bearer fc-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "pi roam");
				assert.equal(body.limit, 5);
				assert.deepEqual(body.sources, ["web"]);
				assert.deepEqual(body.excludeDomains, ["bad.example"]);
				assert.equal(body.tbs, "qdr:d");
				return json({
					success: true,
					data: { web: [{ title: "Pi Roam", url: "https://pi.dev/roam", description: "Agentic OS" }] },
				});
			},
			async () => {
				const answer = await searchFirecrawl(
					"pi roam",
					{ numResults: 5, recencyFilter: "day", domainFilter: ["-bad.example"] },
					"fc-key",
				);
				assert.deepEqual(answer.results, [{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Agentic OS" }]);
			},
		);
	});

	it("reports an unsuccessful envelope with its reason", async () => {
		await withFetch(
			() => json({ success: false, error: "quota exhausted" }),
			async () => {
				await assert.rejects(searchFirecrawl("x", options, "fc-key"), /Firecrawl search failed: quota exhausted/);
			},
		);
	});
});

describe("SearXNG", () => {
	it("normalizes its base URL and searches the instance's JSON API, admitting a loopback address", async () => {
		assert.equal(normalizeSearxngUrl("https://search.example.com/searxng/"), "https://search.example.com/searxng");
		assert.equal(normalizeSearxngUrl("http://127.0.0.1:8888"), "http://127.0.0.1:8888");
		assert.equal(normalizeSearxngUrl("ftp://search.example.com"), null);
		assert.equal(normalizeSearxngUrl("  "), null);

		await withFetch(
			(call) => {
				const url = new URL(call.url);
				assert.equal(url.origin, "http://127.0.0.1:8888");
				assert.equal(url.pathname, "/search");
				assert.equal(url.searchParams.get("q"), "pi roam site:pi.dev");
				assert.equal(url.searchParams.get("format"), "json");
				assert.equal(url.searchParams.get("time_range"), "year");
				return json({
					results: [
						{ title: "Pi Roam", url: "https://pi.dev/roam", content: "Agentic OS" },
						{ title: "Other", url: "https://other.example", content: "filtered" },
					],
					answers: ["Pi Roam is an agentic OS."],
				});
			},
			async () => {
				const answer = await searchSearxng(
					"pi roam",
					{ numResults: 5, recencyFilter: "year", domainFilter: ["pi.dev"] },
					"http://127.0.0.1:8888/",
				);
				assert.deepEqual(answer.results, [{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Agentic OS" }]);
				assert.equal(answer.answer, "Pi Roam is an agentic OS.");
			},
		);
	});
});

describe("DuckDuckGo", () => {
	it("parses its HTML results, decodes uddg links, skips ads and filters excluded domains", async () => {
		const html = `
			<html><body>
			<div class="result result--ad"><a class="result__a" href="https://ads.example/">Ad</a></div>
			<div class="result">
				<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Froam&amp;rut=x">Pi Roam</a>
				<div class="result__snippet">An agentic OS.</div>
			</div>
			<div class="result">
				<a class="result__a" href="https://bad.example/page">Bad</a>
				<div class="result__snippet">Excluded.</div>
			</div>
			</body></html>`;
		await withFetch(
			(call) => {
				assert.equal(call.url.startsWith("https://html.duckduckgo.com/html/?q=pi+roam"), true);
				assert.equal(call.headers.get("accept"), "text/html");
				return text(html, 200, { "content-type": "text/html" });
			},
			async () => {
				const answer = await searchDuckDuckGo("pi roam", { numResults: 5, domainFilter: ["-bad.example"] });
				assert.deepEqual(answer.results, [
					{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "An agentic OS." },
				]);
			},
		);
	});

	it("names a bot check instead of returning nothing", async () => {
		await withFetch(
			() => text('<html><body><div class="anomaly-modal__box">prove you are human</div></body></html>', 202),
			async () => {
				await assert.rejects(searchDuckDuckGo("x", options), /bot check/);
			},
		);
	});
});

describe("Exa", () => {
	it("uses its free MCP endpoint without a key, parsing the text blocks of web_search_exa", async () => {
		const sse = [
			"event: message",
			'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Title: Pi Roam\\nURL: https://pi.dev/roam\\nText: An agentic OS.\\n---\\nTitle: Second\\nURL: https://pi.dev/docs\\nHighlights:\\nDocs text\\n---"}]}}',
		].join("\n");
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://mcp.exa.ai/mcp?tools=web_search_exa");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.method, "tools/call");
				assert.equal(body.params.name, "web_search_exa");
				assert.deepEqual(body.params.arguments, { query: "pi roam", numResults: 5 });
				return text(sse, 200, { "content-type": "text/event-stream" });
			},
			async () => {
				const answer = await searchExa("pi roam", options, undefined);
				assert.deepEqual(answer.results, [
					{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "An agentic OS." },
					{ title: "Second", url: "https://pi.dev/docs", snippet: "Docs text" },
				]);
			},
		);
	});

	it("uses the advanced MCP tool when filters are given and falls back to the basic one when it is refused", async () => {
		const calls: string[] = [];
		await withFetch(
			(call) => {
				const body = JSON.parse(call.body ?? "{}");
				const tool = body.params.name as string;
				calls.push(tool);
				if (tool === "web_search_advanced_exa") {
					return text(
						'data: {"jsonrpc":"2.0","id":1,"result":{"isError":true,"content":[{"type":"text","text":"tool not found"}]}}',
					);
				}
				assert.equal(body.params.arguments.query, "pi roam site:pi.dev past week");
				return text(
					'data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Title: Pi Roam\\nURL: https://pi.dev/roam\\nText: ok"}]}}',
				);
			},
			async () => {
				const answer = await searchExa(
					"pi roam",
					{ numResults: 5, recencyFilter: "week", domainFilter: ["pi.dev"] },
					undefined,
				);
				assert.deepEqual(calls, ["web_search_advanced_exa", "web_search_exa"]);
				assert.deepEqual(answer.results, [{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "ok" }]);
			},
		);
	});

	it("reports the free endpoint's rate limit as its own error", async () => {
		await withFetch(
			() => text('data: {"jsonrpc":"2.0","id":1,"result":{"_meta":{"ai.exa/rateLimited":true},"content":[]}}'),
			async () => {
				await assert.rejects(searchExa("x", options, undefined), (error) => error instanceof ExaMcpRateLimitError);
			},
		);
	});

	it("uses the Exa Search API with a key and maps highlights to snippets", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.exa.ai/search");
				assert.equal(call.headers.get("x-api-key"), "exa-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "pi roam");
				assert.equal(body.numResults, 5);
				assert.deepEqual(body.includeDomains, ["pi.dev"]);
				assert.equal(typeof body.startPublishedDate, "string");
				return json({
					results: [
						{ title: "Pi Roam", url: "https://pi.dev/roam", highlights: ["An agentic", "OS"] },
						{ title: "Second", url: "https://pi.dev/docs", text: "The docs text" },
					],
				});
			},
			async () => {
				const answer = await searchExa(
					"pi roam",
					{ numResults: 5, recencyFilter: "week", domainFilter: ["pi.dev"] },
					"exa-key",
				);
				assert.deepEqual(answer.results, [
					{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "An agentic OS" },
					{ title: "Second", url: "https://pi.dev/docs", snippet: "The docs text" },
				]);
			},
		);
	});
});
