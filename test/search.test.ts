// The search engine's choice and fallback: a named provider alone (with a useful message when it lacks a key), the
// auto chain trying the next provider when one fails or finds nothing, and DuckDuckGo as the keyless last resort.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { providerReady, searchQueries, searchQuery } from "../search.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

const options = { numResults: 5 };

function ddgHtml(title: string, url: string): string {
	return `<div class="result"><a class="result__a" href="${url}">${title}</a><div class="result__snippet">snippet</div></div>`;
}

describe("providerReady", () => {
	it("names what a keyed provider or SearXNG needs until it is configured", () => {
		assert.deepEqual(providerReady("brave", { provider: "auto", searxngUrl: "", keys: {} }), {
			ready: false,
			why: "Brave Search needs an API key: add it in Settings → Web Search",
		});
		assert.deepEqual(providerReady("brave", { provider: "auto", searxngUrl: "", keys: { brave: "k" } }), {
			ready: true,
		});
		assert.deepEqual(providerReady("searxng", { provider: "auto", searxngUrl: "", keys: {} }), {
			ready: false,
			why: "SearXNG needs an instance URL: set it in Settings → Web Search",
		});
		assert.deepEqual(providerReady("searxng", { provider: "auto", searxngUrl: "https://s.example", keys: {} }), {
			ready: true,
		});
		assert.deepEqual(providerReady("exa", { provider: "auto", searxngUrl: "", keys: {} }), { ready: true });
		assert.deepEqual(providerReady("duckduckgo", { provider: "auto", searxngUrl: "", keys: {} }), { ready: true });
		assert.match(
			(providerReady("gemini-web", { provider: "auto", searxngUrl: "", keys: {} }) as { why: string }).why,
			/needs browser cookies/,
		);
		assert.deepEqual(
			providerReady("gemini-web", { provider: "auto", searxngUrl: "", keys: {}, browserCookies: "on" }),
			{ ready: true },
		);
		assert.equal(
			(
				providerReady("cloudflare", { provider: "auto", searxngUrl: "", keys: { cloudflare: "t" } }) as {
					why: string;
				}
			).why.includes("account ID"),
			true,
		);
		assert.equal(
			(providerReady("ninerouter", { provider: "auto", searxngUrl: "", keys: {} }) as { why: string }).why.includes(
				"base URL",
			),
			true,
		);
	});
});

describe("searchQuery with a named provider", () => {
	it("refuses a provider without its key before touching the network", async () => {
		await withFetch(
			() => {
				throw new Error("no request expected");
			},
			async (calls) => {
				const answer = await searchQuery(
					"pi roam",
					options,
					{ provider: "auto", searxngUrl: "", keys: {} },
					"brave",
				);
				assert.equal(answer.provider, undefined);
				assert.deepEqual(answer.results, []);
				assert.equal(answer.error, "Brave Search needs an API key: add it in Settings → Web Search");
				assert.equal(calls.length, 0);
			},
		);
	});

	it("uses DuckDuckGo keyless and reports its results with the provider name", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url.startsWith("https://html.duckduckgo.com/html/"), true);
				return text(ddgHtml("Pi Roam", "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Froam"));
			},
			async () => {
				const answer = await searchQuery(
					"pi roam",
					options,
					{ provider: "auto", searxngUrl: "", keys: {} },
					"duckduckgo",
				);
				assert.equal(answer.provider, "duckduckgo");
				assert.deepEqual(answer.results, [{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "snippet" }]);
				assert.equal(answer.error, undefined);
			},
		);
	});
});

describe("searchQuery in auto", () => {
	it("falls from a failing Exa free endpoint to a configured keyed provider", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				if (url.hostname === "mcp.exa.ai") return text("upstream unavailable", 503);
				if (url.hostname === "api.search.brave.com") {
					return json({
						web: { results: [{ title: "Pi Roam", url: "https://pi.dev/roam", description: "Agentic OS" }] },
					});
				}
				throw new Error(`unexpected host ${url.hostname}`);
			},
			async (calls) => {
				const answer = await searchQuery("pi roam", options, {
					provider: "auto",
					searxngUrl: "",
					keys: { brave: "brave-key" },
				});
				assert.equal(answer.provider, "brave");
				assert.deepEqual(answer.results, [{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Agentic OS" }]);
				assert.equal(
					calls.some((call) => call.url.includes("mcp.exa.ai")),
					true,
				);
				assert.equal(
					calls.some((call) => call.url.includes("api.search.brave.com")),
					true,
				);
			},
		);
	});

	it("tries SearXNG first when its URL is set", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				assert.equal(url.origin, "http://127.0.0.1:8888");
				return json({ results: [{ title: "From SearXNG", url: "https://pi.dev/roam", content: "ok" }] });
			},
			async (calls) => {
				const answer = await searchQuery("pi roam", options, {
					provider: "auto",
					searxngUrl: "http://127.0.0.1:8888",
					keys: { brave: "brave-key" },
				});
				assert.equal(answer.provider, "searxng");
				assert.equal(calls.length, 1);
			},
		);
	});

	it("falls through to DuckDuckGo when free Exa fails and no other provider is configured", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				if (url.hostname === "mcp.exa.ai") return text("down", 500);
				if (url.hostname === "html.duckduckgo.com") {
					return text(ddgHtml("Pi Roam", "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fpi.dev%2Froam"));
				}
				throw new Error(`unexpected host ${url.hostname}`);
			},
			async () => {
				const answer = await searchQuery("pi roam", options, { provider: "auto", searxngUrl: "", keys: {} });
				assert.equal(answer.provider, "duckduckgo");
				assert.equal(answer.results.length, 1);
			},
		);
	});

	it("names every attempt when every provider fails", async () => {
		await withFetch(
			() => text("down", 500),
			async () => {
				const answer = await searchQuery("pi roam", options, { provider: "auto", searxngUrl: "", keys: {} });
				assert.equal(answer.provider, undefined);
				assert.deepEqual(answer.results, []);
				assert.match(answer.error ?? "", /Every search provider failed/);
				assert.match(answer.error ?? "", /Exa: /);
				assert.match(answer.error ?? "", /DuckDuckGo: /);
			},
		);
	});
});

describe("searchQueries", () => {
	it("searches each query separately, answering one result set per query in order", async () => {
		await withFetch(
			(call) => {
				const q = new URL(call.url).searchParams.get("q") ?? "";
				return text(
					ddgHtml(
						`Result for ${q}`,
						`https://duckduckgo.com/l/?uddg=${encodeURIComponent(`https://pi.dev/${encodeURIComponent(q)}`)}`,
					),
				);
			},
			async () => {
				const answers = await searchQueries(["alpha", "beta"], options, {
					provider: "duckduckgo",
					searxngUrl: "",
					keys: {},
				});
				assert.deepEqual(
					answers.map((answer) => [answer.query, answer.provider, answer.results[0]?.title]),
					[
						["alpha", "duckduckgo", "Result for alpha"],
						["beta", "duckduckgo", "Result for beta"],
					],
				);
			},
		);
	});

	describe("custom providers through searchQuery", () => {
		it("routes a named custom provider to its configured request and maps the results", async () => {
			await withFetch(
				(call) => {
					assert.equal(call.url, "https://api.example/search?q=pi%20roam");
					return json({ results: [{ title: "C", url: "https://pi.dev/c", snippet: "custom" }] });
				},
				async () => {
					const answer = await searchQuery(
						"pi roam",
						options,
						{
							provider: "auto",
							searxngUrl: "",
							keys: {},
							custom: {
								myengine: {
									url: "https://api.example/search?q={query}",
									results: "results",
									fields: { title: "title", url: "url", snippet: "snippet" },
								},
							},
						},
						"myengine",
					);
					assert.equal(answer.provider, "myengine");
					assert.deepEqual(answer.results, [{ title: "C", url: "https://pi.dev/c", snippet: "custom" }]);
				},
			);
		});
	});
});
