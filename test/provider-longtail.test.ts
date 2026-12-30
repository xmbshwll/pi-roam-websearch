// The long-tail providers against a stubbed network: Parallel MCP (JSON-RPC over HTTP), degoog, 9router, Cloudflare
// Web Search, Tabstack Research (SSE), and Z.AI and Baizhi through their MCP servers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	searchBaizhi,
	searchCloudflare,
	searchDegoog,
	searchNineRouter,
	searchParallelMcp,
	searchTabstack,
	searchZai,
} from "../provider-longtail.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

const options = { numResults: 5 };

describe("Parallel MCP", () => {
	it("calls web_search without a key and maps structured results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://search.parallel.ai/mcp");
				assert.equal(call.headers.get("authorization"), null);
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.method, "tools/call");
				assert.equal(body.params.name, "web_search");
				assert.equal(body.params.arguments.objective, "pi roam");
				return json({
					result: {
						structuredContent: {
							results: [{ url: "https://pi.dev/1", title: "P1", excerpts: ["first excerpt", "second"] }],
						},
					},
				});
			},
			async () => {
				const answer = await searchParallelMcp("pi roam", options, undefined);
				assert.deepEqual(answer.results, [
					{ title: "P1", url: "https://pi.dev/1", snippet: "first excerpt second" },
				]);
			},
		);
	});

	it("parses the text-block form and reports an error payload", async () => {
		await withFetch(
			() =>
				text(
					'event: message\ndata: {"result":{"content":[{"type":"text","text":"Title: P\\nURL: https://pi.dev/t\\nText: excerpt text"}]}}',
				),
			async () => {
				const answer = await searchParallelMcp("q", options, "par-key");
				assert.equal(answer.results[0]?.url, "https://pi.dev/t");
				assert.equal(answer.results[0]?.snippet, "excerpt text");
			},
		);
		await withFetch(
			() => json({ error: { message: "bad request" } }),
			async () => {
				await assert.rejects(searchParallelMcp("q", options, undefined), /Parallel MCP error: bad request/);
			},
		);
	});
});

describe("degoog", () => {
	it("posts to the instance's /api/search with the site terms and maps results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "http://127.0.0.1:9999/api/search");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "pi roam site:pi.dev");
				assert.equal(body.type, "web");
				assert.equal(body.time, "week");
				assert.equal(call.headers.get("authorization"), "Bearer degoog-key");
				return json({ results: [{ title: "D", url: "https://pi.dev/d", snippet: "degoog snippet" }] });
			},
			async () => {
				const answer = await searchDegoog(
					"pi roam",
					{ ...options, recencyFilter: "week", domainFilter: ["pi.dev"] },
					"http://127.0.0.1:9999/",
					"degoog-key",
				);
				assert.deepEqual(answer.results, [{ title: "D", url: "https://pi.dev/d", snippet: "degoog snippet" }]);
			},
		);
	});
});

describe("9router", () => {
	it("posts to <base>/search with a bearer key and maps results and answer", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "http://127.0.0.1:7777/v1/search");
				assert.equal(call.headers.get("authorization"), "Bearer router-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.provider, "serper");
				assert.equal(body.query, "q");
				assert.equal(body.max_results, 5);
				return json({
					results: [{ title: "R", url: "https://pi.dev/r", snippet: "router" }],
					answer: "Router answer",
				});
			},
			async () => {
				const answer = await searchNineRouter("q", options, "http://127.0.0.1:7777/v1/", "router-key");
				assert.deepEqual(answer.results, [{ title: "R", url: "https://pi.dev/r", snippet: "router" }]);
				assert.equal(answer.answer, "Router answer");
			},
		);
	});
});

describe("Cloudflare Web Search", () => {
	it("posts to the account's ai/websearch endpoint with the gateway id and maps items", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.cloudflare.com/client/v4/accounts/acct-1/ai/websearch/");
				assert.equal(call.headers.get("authorization"), "Bearer cf-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.query, "q site:pi.dev");
				assert.equal(body.provider, "ceramic");
				assert.deepEqual(body.options, { gateway: { id: "default" } });
				return json({
					result: { items: [{ title: "CF", url: "https://pi.dev/cf", description: "cloudflare snippet" }] },
				});
			},
			async () => {
				const answer = await searchCloudflare(
					"q",
					{ ...options, domainFilter: ["pi.dev"] },
					"cf-key",
					"acct-1",
					"",
				);
				assert.deepEqual(answer.results, [
					{ title: "CF", url: "https://pi.dev/cf", snippet: "cloudflare snippet" },
				]);
			},
		);
	});
});

describe("Tabstack Research", () => {
	it("reads the complete SSE event's report and cited pages", async () => {
		const events = [
			'event: progress\ndata: {"stage":"searching"}',
			'event: complete\ndata: {"report":"# Report\\nCited [1].","metadata":{"citedPages":[{"url":"https://pi.dev/ts","title":"TS","summary":"page summary"},{"url":"https://other.example","title":"Off"}]}}',
		].join("\n\n");
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.tabstack.ai/v1/research");
				assert.equal(call.headers.get("accept"), "text/event-stream");
				assert.deepEqual(JSON.parse(call.body ?? "{}"), { query: "q", mode: "fast" });
				return text(`${events}\n\n`);
			},
			async () => {
				const answer = await searchTabstack("q", { ...options, domainFilter: ["pi.dev"] }, "ts-key");
				assert.equal(answer.answer, "# Report\nCited [1].");
				assert.deepEqual(answer.results, [{ title: "TS", url: "https://pi.dev/ts", snippet: "page summary" }]);
			},
		);
	});

	it("names an error event", async () => {
		await withFetch(
			() => text('event: error\ndata: {"message":"quota exceeded"}\n\n'),
			async () => {
				await assert.rejects(searchTabstack("q", options, "ts-key"), /Tabstack Research error: quota exceeded/);
			},
		);
	});
});

describe("Z.AI and Baizhi through MCP", () => {
	it("runs the MCP handshake (initialize, tools/list, tools/call) keeping the session id, and maps results", async () => {
		await withFetch(
			(call) => {
				const body = JSON.parse(call.body ?? "{}") as { id?: number; method: string; params?: { name?: string } };
				assert.equal(call.headers.get("authorization"), "Bearer mcp-key");
				if (call.url.startsWith("https://api.z.ai/")) {
					if (body.method === "initialize") {
						return new Response(
							JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-03-26" } }),
							{
								status: 200,
								headers: { "content-type": "application/json", "mcp-session-id": "sess-z" },
							},
						);
					}
					assert.equal(call.headers.get("mcp-session-id"), "sess-z");
					if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
					if (body.method === "tools/list") {
						return json({ jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "web_search_prime" }] } });
					}
					if (body.method === "tools/call") {
						assert.equal(body.params?.name, "web_search_prime");
						return json({
							jsonrpc: "2.0",
							id: body.id,
							result: {
								content: [
									{
										type: "text",
										text: JSON.stringify([{ link: "https://pi.dev/z", title: "Z", content: "z snippet" }]),
									},
								],
							},
						});
					}
				}
				if (call.url.startsWith("https://agent-toolkit.app.baizhi.cloud/")) {
					if (body.method === "initialize") return json({ jsonrpc: "2.0", id: body.id, result: {} });
					if (body.method === "notifications/initialized") return new Response(null, { status: 202 });
					if (body.method === "tools/call") {
						assert.equal(body.params?.name, "websearch_search");
						return json({
							jsonrpc: "2.0",
							id: body.id,
							result: { content: [{ type: "text", text: "Baizhi answer text" }] },
						});
					}
				}
				throw new Error(`unexpected MCP call ${call.url} ${body.method}`);
			},
			async () => {
				const zai = await searchZai("q", { ...options, recencyFilter: "day", domainFilter: ["pi.dev"] }, "mcp-key");
				assert.deepEqual(zai.results, [{ title: "Z", url: "https://pi.dev/z", snippet: "z snippet" }]);
				const baizhi = await searchBaizhi("q", options, "mcp-key");
				assert.equal(baizhi.answer, "Baizhi answer text");
				assert.deepEqual(baizhi.results, []);
			},
		);
	});
});
