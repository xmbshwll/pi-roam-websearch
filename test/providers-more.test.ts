// The added search providers against a stubbed network: OpenAI and xAI (Responses API web_search), Gemini (Google
// Search grounding), Mistral, and the REST providers DeepSeek, Ollama, Kagi, Bocha, Valyu, You.com, Linkup, Parallel,
// AnySearch, Keenable and Ceramic: request shape and result mapping.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { searchGemini } from "../provider-gemini.ts";
import {
	searchAnySearch,
	searchBocha,
	searchCeramic,
	searchDeepSeek,
	searchKagi,
	searchKeenable,
	searchLinkup,
	searchMistral,
	searchOllama,
	searchParallel,
	searchQuerit,
	searchSearchinfinity,
	searchTinyFish,
	searchValyu,
	searchYou,
} from "../provider-more.ts";
import { searchOpenAI, searchXai } from "../provider-openai.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

const options = { numResults: 5 };

describe("OpenAI Responses web_search", () => {
	it("posts the model, instruction and web_search tool with domain filters, and reads answer, citations and sources", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.openai.com/v1/responses");
				assert.equal(call.headers.get("authorization"), "Bearer openai-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.model, "gpt-6-luna");
				assert.equal(body.tools[0].type, "web_search");
				assert.deepEqual(body.tools[0].filters, { allowed_domains: ["pi.dev"], blocked_domains: ["bad.example"] });
				assert.match(body.input[0].content[0].text, /Pi Roam plugins\?$/);
				return json({
					output: [
						{ type: "web_search_call", action: { sources: [{ url: "https://pi.dev/a", title: "A" }] } },
						{
							type: "message",
							content: [
								{
									type: "output_text",
									text: "Pi Roam has plugins.",
									annotations: [
										{
											type: "url_citation",
											url: "https://pi.dev/b",
											title: "B",
											start_index: 0,
											end_index: 10,
										},
									],
								},
							],
						},
					],
				});
			},
			async () => {
				const answer = await searchOpenAI(
					"Pi Roam plugins?",
					{ ...options, domainFilter: ["pi.dev", "-bad.example"] },
					"openai-key",
				);
				assert.equal(answer.answer, "Pi Roam has plugins.");
				assert.deepEqual(answer.results, [
					{ title: "B", url: "https://pi.dev/b", snippet: "Pi Roam ha" },
					{ title: "A", url: "https://pi.dev/a", snippet: "" },
				]);
			},
		);
	});

	it("takes a per-call model and refuses an answer that never ran web_search", async () => {
		await withFetch(
			(call) => {
				const body = JSON.parse(call.body ?? "{}");
				if (body.model === "custom-model") {
					return json({ output: [{ type: "message", content: [{ type: "output_text", text: "No search" }] }] });
				}
				return json({
					output: [
						{ type: "web_search_call", action: { sources: [] } },
						{ type: "message", content: [{ text: "ok" }] },
					],
				});
			},
			async () => {
				await assert.rejects(searchOpenAI("q", options, "key", "custom-model"), /returned no web_search_call/);
				const answer = await searchOpenAI("q", options, "key", "other");
				assert.equal(answer.answer, "ok");
			},
		);
	});
});

describe("xAI Responses web_search", () => {
	it("posts the model and input string, and reads message annotations and top-level citations", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.x.ai/v1/responses");
				assert.equal(call.headers.get("authorization"), "Bearer xai-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.model, "grok-4.5");
				assert.equal(body.tools[0].type, "web_search");
				assert.match(body.input, /Search the web and answer using only what the web results say/);
				assert.match(body.input, /q$/);
				return json({
					output: [
						{
							type: "message",
							content: [
								{
									type: "output_text",
									text: "Answer text",
									annotations: [{ type: "url_citation", url: "https://a.example", title: "A" }],
								},
							],
						},
					],
					citations: ["https://b.example"],
				});
			},
			async () => {
				const answer = await searchXai("q", options, "xai-key");
				assert.equal(answer.answer, "Answer text");
				assert.deepEqual(
					answer.results.map((result) => result.url),
					["https://a.example", "https://b.example"],
				);
			},
		);
	});
});

describe("Gemini API search with Google Search grounding", () => {
	it("posts google_search grounding and maps the answer and grounding chunks", async () => {
		await withFetch(
			(call) => {
				assert.equal(
					call.url,
					"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
				);
				assert.equal(call.headers.get("x-goog-api-key"), "gem-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.deepEqual(body.tools, [{ google_search: {} }]);
				assert.equal(body.contents[0].parts[0].text, "pi roam");
				return json({
					candidates: [
						{
							content: { parts: [{ text: "Grounded answer" }] },
							groundingMetadata: {
								groundingChunks: [{ web: { uri: "https://g.example/1", title: "G1" } }],
							},
						},
					],
				});
			},
			async () => {
				const answer = await searchGemini("pi roam", options, "gem-key");
				assert.equal(answer.answer, "Grounded answer");
				assert.deepEqual(answer.results, [{ title: "G1", url: "https://g.example/1", snippet: "" }]);
			},
		);
	});
});

describe("Mistral Conversations web_search", () => {
	it("posts inputs and the web_search tool, and reads the answer text and tool references", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.mistral.ai/v1/conversations");
				assert.equal(call.headers.get("authorization"), "Bearer mistral-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.model, "mistral-small-latest");
				assert.deepEqual(body.tools, [{ type: "web_search" }]);
				assert.match(body.inputs[0].content, /q$/);
				return json({
					outputs: [
						{
							type: "message.output",
							content: [
								{ type: "text", text: "Mistral answer" },
								{ type: "tool_reference", url: "https://m.example", title: "M", description: "M snippet" },
							],
						},
					],
				});
			},
			async () => {
				const answer = await searchMistral("q", options, "mistral-key");
				assert.equal(answer.answer, "Mistral answer");
				assert.deepEqual(answer.results, [{ title: "M", url: "https://m.example", snippet: "M snippet" }]);
			},
		);
	});
});

describe("REST search providers", () => {
	it("DeepSeek searches /v1/tools/search with a bearer key and maps summary/snippet", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.deepseek.com/v1/tools/search");
				assert.equal(call.headers.get("authorization"), "Bearer ds-key");
				assert.deepEqual(JSON.parse(call.body ?? "{}"), { query: "q", count: 5 });
				return json({ results: [{ title: "D", url: "https://d.example", summary: "summary text" }] });
			},
			async () => {
				const answer = await searchDeepSeek("q", options, "ds-key");
				assert.deepEqual(answer.results, [{ title: "D", url: "https://d.example", snippet: "summary text" }]);
			},
		);
	});

	it("Ollama searches its web_search endpoint and maps results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://ollama.com/api/web_search");
				assert.equal(call.headers.get("authorization"), "Bearer ol-key");
				return json({ results: [{ title: "O", url: "https://o.example", content: "ollama content" }] });
			},
			async () => {
				const answer = await searchOllama("q", options, "ol-key");
				assert.deepEqual(answer.results, [{ title: "O", url: "https://o.example", snippet: "ollama content" }]);
			},
		);
	});

	it("Kagi posts query and limit and walks nested result items", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://kagi.com/api/v1/search");
				assert.equal(call.headers.get("authorization"), "Bearer kagi-key");
				assert.deepEqual(JSON.parse(call.body ?? "{}"), { query: "q", limit: 5 });
				return json({
					data: {
						search: [
							{ t: 0, title: "K", url: "https://k.example", snippet: "kagi snippet" },
							[{ url: "https://k2.example", title: "K2" }],
						],
					},
				});
			},
			async () => {
				const answer = await searchKagi("q", options, "kagi-key");
				assert.deepEqual(answer.results, [
					{ title: "K", url: "https://k.example", snippet: "kagi snippet" },
					{ title: "K2", url: "https://k2.example", snippet: "" },
				]);
			},
		);
	});

	it("Bocha maps freshness and reads data.webPages.value", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.bochaai.com/v1/web-search");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.freshness, "oneWeek");
				assert.equal(body.count, 5);
				return json({
					code: 200,
					data: { webPages: { value: [{ title: "B", url: "https://b.example", summary: "bocha" }] } },
				});
			},
			async () => {
				const answer = await searchBocha("q", { ...options, recencyFilter: "week" }, "bocha-key");
				assert.deepEqual(answer.results, [{ title: "B", url: "https://b.example", snippet: "bocha" }]);
			},
		);
	});

	it("Valyu sends x-api-key and domain filters and maps content", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.valyu.ai/v1/search");
				assert.equal(call.headers.get("x-api-key"), "valyu-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.deepEqual(body.included_sources, ["valyu.example"]);
				return json({
					success: true,
					results: [{ title: "V", url: "https://valyu.example/1", content: "valyu content" }],
				});
			},
			async () => {
				const answer = await searchValyu("q", { ...options, domainFilter: ["valyu.example"] }, "valyu-key");
				assert.equal(answer.results[0]?.snippet, "valyu content");
			},
		);
	});

	it("You.com posts X-API-Key and reads results.web", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://ydc-index.io/v1/search");
				assert.equal(call.headers.get("x-api-key"), "you-key");
				return json({ results: { web: [{ title: "Y", url: "https://y.example", description: "you desc" }] } });
			},
			async () => {
				const answer = await searchYou("q", options, "you-key");
				assert.deepEqual(answer.results, [{ title: "Y", url: "https://y.example", snippet: "you desc" }]);
			},
		);
	});

	it("Linkup posts a standard search with domain filters and maps content", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.linkup.so/v1/search");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.depth, "standard");
				assert.deepEqual(body.includeDomains, ["l.example"]);
				return json({ results: [{ name: "L", url: "https://l.example", content: "linkup content" }] });
			},
			async () => {
				const answer = await searchLinkup("q", { ...options, domainFilter: ["l.example"] }, "linkup-key");
				assert.deepEqual(answer.results, [{ title: "L", url: "https://l.example", snippet: "linkup content" }]);
			},
		);
	});

	it("Parallel posts objective, queries and advanced settings, and joins excerpts", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.parallel.ai/v1/search");
				assert.equal(call.headers.get("x-api-key"), "par-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.objective, "q");
				assert.deepEqual(body.search_queries, ["q"]);
				assert.equal(body.advanced_settings.max_results, 5);
				return json({ results: [{ title: "P", url: "https://p.example", excerpts: ["one", "two"] }] });
			},
			async () => {
				const answer = await searchParallel("q", options, "par-key");
				assert.deepEqual(answer.results, [{ title: "P", url: "https://p.example", snippet: "one two" }]);
			},
		);
	});

	it("AnySearch works without a key (no Authorization header) and maps results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.anysearch.com/v1/search");
				assert.equal(call.headers.get("authorization"), null);
				assert.deepEqual(JSON.parse(call.body ?? "{}"), { query: "q", max_results: 5 });
				return json({ results: [{ title: "A", url: "https://a.example", snippet: "any" }] });
			},
			async () => {
				const answer = await searchAnySearch("q", options, undefined);
				assert.deepEqual(answer.results, [{ title: "A", url: "https://a.example", snippet: "any" }]);
			},
		);
	});

	it("Keenable uses its public endpoint without a key and the keyed endpoint with X-API-Key", async () => {
		await withFetch(
			(call) => {
				const publicCall = call.url === "https://api.keenable.ai/v1/search/public";
				assert.equal(publicCall, call.headers.get("x-api-key") === null);
				return json({ results: [{ title: "K", url: "https://ke.example", snippet: "keen" }] });
			},
			async (calls) => {
				const answer = await searchKeenable("q", options, undefined);
				assert.equal(answer.results[0]?.snippet, "keen");
				await searchKeenable("q", options, "keen-key");
				assert.equal(calls.length, 2);
				assert.equal(calls[0]!.url, "https://api.keenable.ai/v1/search/public");
				assert.equal(calls[1]!.url, "https://api.keenable.ai/v1/search");
				assert.equal(calls[1]!.headers.get("x-api-key"), "keen-key");
			},
		);
	});

	it("Ceramic posts a bearer key and reads result.results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.ceramic.ai/search");
				assert.equal(call.headers.get("authorization"), "Bearer cer-key");
				return json({
					result: { results: [{ title: "C", url: "https://c.example", description: "ceramic desc" }] },
				});
			},
			async () => {
				const answer = await searchCeramic("q", options, "cer-key");
				assert.deepEqual(answer.results, [{ title: "C", url: "https://c.example", snippet: "ceramic desc" }]);
			},
		);
	});

	it("reports a provider's error body with the key redacted", async () => {
		await withFetch(
			() => text("invalid key cer-secret-1234", 401),
			async () => {
				await assert.rejects(searchCeramic("q", options, "cer-secret-1234"), (error: Error) => {
					return !error.message.includes("cer-secret-1234") && /Ceramic error 401/.test(error.message);
				});
			},
		);
	});
});

describe("TinyFish, Searchinfinity and Querit", () => {
	it("TinyFish sends a GET with X-API-Key, domains and recency minutes", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				assert.equal(url.origin + url.pathname, "https://api.search.tinyfish.ai/");
				assert.equal(call.method, "GET");
				assert.equal(call.headers.get("x-api-key"), "tf-key");
				assert.equal(url.searchParams.get("query"), "q");
				assert.equal(url.searchParams.get("include_domains"), "pi.dev");
				assert.equal(url.searchParams.get("exclude_domains"), "bad.example");
				assert.equal(url.searchParams.get("recency_minutes"), "10080");
				return json({ results: [{ title: "T", url: "https://pi.dev/t", snippet: "tiny" }] });
			},
			async () => {
				const answer = await searchTinyFish(
					"q",
					{ ...options, recencyFilter: "week", domainFilter: ["pi.dev", "-bad.example"] },
					"tf-key",
				);
				assert.deepEqual(answer.results, [{ title: "T", url: "https://pi.dev/t", snippet: "tiny" }]);
			},
		);
	});

	it("Searchinfinity posts its capitalized body and reads Result.WebResults", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://torchlight.byteintlapi.com/search_api/web_search");
				assert.equal(call.headers.get("authorization"), "Bearer si-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.Query, "q");
				assert.equal(body.Count, 5);
				assert.equal(body.TimeRange, "OneDay");
				assert.deepEqual(body.Filter, { Sites: "pi.dev", BlockHosts: "bad.example" });
				return json({ Result: { WebResults: [{ Title: "S", Url: "https://pi.dev/s", Summary: "summary" }] } });
			},
			async () => {
				const answer = await searchSearchinfinity(
					"q",
					{ ...options, recencyFilter: "day", domainFilter: ["pi.dev", "-bad.example"] },
					"si-key",
				);
				assert.deepEqual(answer.results, [{ title: "S", url: "https://pi.dev/s", snippet: "summary" }]);
			},
		);
	});

	it("Querit posts filters under filters and reads results.result", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.querit.ai/v1/search");
				assert.equal(call.headers.get("authorization"), "Bearer q-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "q");
				assert.equal(body.count, 5);
				assert.deepEqual(body.filters, {
					sites: { include: ["pi.dev"], exclude: ["bad.example"] },
					timeRange: { date: "m1" },
				});
				return json({ results: { result: [{ title: "Q", url: "https://pi.dev/q", snippet: "querit" }] } });
			},
			async () => {
				const answer = await searchQuerit(
					"q",
					{ ...options, recencyFilter: "month", domainFilter: ["pi.dev", "-bad.example"] },
					"q-key",
				);
				assert.deepEqual(answer.results, [{ title: "Q", url: "https://pi.dev/q", snippet: "querit" }]);
			},
		);
	});
});
