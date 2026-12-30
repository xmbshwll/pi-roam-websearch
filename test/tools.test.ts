// The agent tools' formatting and cached content: bounded inline answers that name the responseId, the content tool's
// listing, paging and text search, and the argument checks before any server call.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_STORED_RESPONSES, ResponseCache } from "../cache.ts";
import type { FetchOutcome, SearchOutcome, SourceCheckOutcome } from "../contract.ts";
import { CONTENT_TOOL, SEARCH_TOOL, SOURCE_CHECK_TOOL } from "../own.ts";
import { buildResearchArtifact, withClaimAssessment } from "../source-check.ts";
import { contentTool, fetchTool, type SearchRunner, searchTool, sourceCheckTool } from "../tools.ts";

type Reply = { output: { type: string; text: string }[]; structuredOutput?: unknown; isError?: boolean };
type Executable = (args: object, api: unknown, context: unknown) => Promise<Reply>;

const run = (tool: object, args: object) => (tool as { execute: Executable }).execute(args, {}, {});

const pages: FetchOutcome = {
	pages: [
		{ url: "https://pi.dev/roam", title: "Pi Roam", content: "The agentic OS for people and agents." },
		{ url: "https://pi.dev/broken", title: "", content: "", error: "HTTP 404: Not Found" },
	],
};

function runner(handlers: {
	search?: (args: object) => Promise<SearchOutcome>;
	fetch?: (args: object) => Promise<FetchOutcome>;
	sourceCheck?: (args: object) => Promise<SourceCheckOutcome>;
}): SearchRunner {
	return {
		search: async (args: object) => handlers.search?.(args) ?? { queries: [] },
		fetch: async (args: object) => handlers.fetch?.(args) ?? { pages: [] },
		sourceCheck: async (args: object) =>
			handlers.sourceCheck?.(args) ?? Promise.reject(new Error("no sourceCheck handler")),
	} as unknown as SearchRunner;
}

describe("search tool", () => {
	it("answers the results, names the provider and stores the full answers under a responseId", async () => {
		const tool = searchTool(
			runner({
				search: async () => ({
					queries: [
						{
							query: "pi roam",
							provider: "exa",
							results: [
								{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "An agentic OS." },
								{ title: "Docs", url: "https://pi.dev/docs", snippet: "The docs." },
							],
						},
					],
				}),
			}),
			30_000,
		);
		const reply = await run(tool, { query: "pi roam" });
		const text = reply.output[0]!.text;
		assert.match(text, /"pi roam" · Exa — 2 result\(s\)/);
		assert.match(text, /1\. Pi Roam\n {3}https:\/\/pi\.dev\/roam\n {3}An agentic OS\./);
		assert.match(text, /responseId: [\w-]+ — call xmbshwll__web_search__tools__content/);
		const value = reply.structuredOutput as {
			responseId: string;
			queries: { provider?: string; results: unknown[] }[];
		};
		assert.equal(typeof value.responseId, "string");
		assert.equal(value.queries[0]!.provider, "exa");
		assert.equal(value.queries[0]!.results.length, 2);
	});

	it("reports a failed query with its reason and still returns a responseId", async () => {
		const tool = searchTool(
			runner({ search: async () => ({ queries: [{ query: "x", results: [], error: "Every provider failed" }] }) }),
			30_000,
		);
		const reply = await run(tool, { query: "x" });
		assert.match(reply.output[0]!.text, /Search "x" failed: Every provider failed/);
		assert.match(reply.output[0]!.text, /responseId: /);
	});

	it("checks that one of query or queries is given, never both and never more than five", async () => {
		const tool = searchTool(runner({}), 30_000);
		await assert.rejects(run(tool, {}), /pass query or queries \(up to five\) to search/);
		await assert.rejects(run(tool, { query: "a", queries: ["b"] }), /pass query or queries, not both/);
		await assert.rejects(run(tool, { queries: ["1", "2", "3", "4", "5", "6"] }), /at most five queries per call/);
		await assert.rejects(run(tool, { query: "   " }), /a query is blank/);
	});
});

describe("fetch tool", () => {
	it("answers each page's title and text, names failures, and stores the full pages", async () => {
		const tool = fetchTool(runner({ fetch: async () => pages }), 30_000);
		const reply = await run(tool, { urls: ["https://pi.dev/roam", "https://pi.dev/broken"] });
		const text = reply.output[0]!.text;
		assert.match(text, /\[0\] Pi Roam\nhttps:\/\/pi\.dev\/roam\n\nThe agentic OS/);
		assert.match(text, /\[1\] https:\/\/pi\.dev\/broken\nFetch failed: HTTP 404: Not Found/);
		assert.match(text, /responseId: /);
		const value = reply.structuredOutput as {
			responseId: string;
			urls: { url: string; content: string; error?: string }[];
		};
		assert.equal(value.urls.length, 2);
		assert.equal(value.urls[0]!.content, "The agentic OS for people and agents.");
		assert.equal(value.urls[1]!.error, "HTTP 404: Not Found");
	});

	it("cuts the inline text past its limit and says where the rest is", async () => {
		const long = "abcdefghij".repeat(100);
		const tool = fetchTool(
			runner({ fetch: async () => ({ pages: [{ url: "https://pi.dev/long", title: "Long", content: long }] }) }),
			300,
		);
		const reply = await run(tool, { url: "https://pi.dev/long" });
		const text = reply.output[0]!.text;
		assert.equal(text.includes("abcdefghij".repeat(60)), false);
		assert.match(text, /\[…cut; read the rest with xmbshwll__web_search__tools__content\]/);
		assert.equal((reply.structuredOutput as { urls: { content: string }[] }).urls[0]!.content, long);
	});

	it("checks url and urls like the search tool does", async () => {
		const tool = fetchTool(runner({}), 30_000);
		await assert.rejects(
			run(tool, { url: "https://a.example", urls: ["https://b.example"] }),
			/pass url or urls, not both/,
		);
		await assert.rejects(run(tool, { urls: [] }), /pass url or urls \(up to five\) to fetch/);
	});
});

describe("content tool", () => {
	it("lists a multi-item response, then pages an item by index with offset and limit", async () => {
		const search = searchTool(
			runner({
				search: async () => ({
					queries: [
						{
							query: "alpha",
							provider: "duckduckgo",
							results: [{ title: "A", url: "https://a.example", snippet: "first" }],
						},
						{
							query: "beta",
							provider: "duckduckgo",
							results: [{ title: "B", url: "https://b.example", snippet: "second" }],
						},
					],
				}),
			}),
			30_000,
		);
		const searched = await run(search, { queries: ["alpha", "beta"] });
		const { responseId } = searched.structuredOutput as { responseId: string };
		const content = contentTool(30_000);

		const listed = await run(content, { responseId });
		assert.match(listed.output[0]!.text, /holds 2 stored queries/);
		assert.match(listed.output[0]!.text, /\[0\] alpha — \d+ characters/);
		assert.match(listed.output[0]!.text, /\[1\] beta — \d+ characters/);

		const picked = await run(content, { responseId, queryIndex: 1 });
		const pickedText = picked.output[0]!.text;
		assert.match(pickedText, /\[1\] beta — characters 0–/);
		assert.match(pickedText, /1\. B\n {3}https:\/\/b\.example\n {3}second/);

		const sliced = await run(content, { responseId, queryIndex: 0, offset: 0, limit: 12 });
		const value = sliced.structuredOutput as { offset: number; total: number; more: boolean; text: string };
		assert.equal(value.offset, 0);
		assert.equal(value.more, true);
		assert.match(
			value.text,
			/\[More: call xmbshwll__web_search__tools__content\(\{ responseId: "[\w-]+", queryIndex: 0, offset: 12, limit: 12 \}\)\]/,
		);
	});

	it("finds text case-insensitively or exactly, across items when no picker is given", async () => {
		const fetched = await run(fetchTool(runner({ fetch: async () => pages }), 30_000), {
			url: "https://pi.dev/roam",
		});
		const { responseId } = fetched.structuredOutput as { responseId: string };
		const content = contentTool(30_000);
		const found = await run(content, { responseId, findText: "AGENTIC" });
		const value = found.structuredOutput as { matches: { offset: number; excerpt: string }[] };
		assert.equal(value.matches.length, 1);
		assert.equal(value.matches[0]!.offset, "The ".length);
		assert.match(value.matches[0]!.excerpt, /agentic OS/);
		const exact = await run(content, { responseId, findText: "AGENTIC", findMode: "exact" });
		assert.match(exact.output[0]!.text, /No exact matches/);
	});

	it("reports a failed stored page as an error entry and explains a missing responseId", async () => {
		const fetched = await run(fetchTool(runner({ fetch: async () => pages }), 30_000), {
			urls: ["https://pi.dev/roam", "https://pi.dev/broken"],
		});
		const { responseId } = fetched.structuredOutput as { responseId: string };
		const content = contentTool(30_000);
		const failed = await run(content, { responseId, urlIndex: 1 });
		assert.equal((failed.structuredOutput as { found: string }).found, "error");
		assert.match(failed.output[0]!.text, /is a failed entry: HTTP 404: Not Found/);

		const missing = await run(content, { responseId: "nope" });
		assert.equal((missing.structuredOutput as { found: string }).found, "none");
		assert.match(missing.output[0]!.text, /No stored results for responseId "nope"/);
	});

	it("refuses mismatched pickers, limits past the inline limit, and findText with offset or limit", async () => {
		const fetched = await run(fetchTool(runner({ fetch: async () => pages }), 30_000), {
			url: "https://pi.dev/roam",
		});
		const { responseId } = fetched.structuredOutput as { responseId: string };
		const content = contentTool(1_000);
		await assert.rejects(run(content, { responseId, queryIndex: 0 }), /holds fetched pages; use urlIndex or url/);
		await assert.rejects(
			run(content, { responseId, urlIndex: 0, url: "https://pi.dev/roam" }),
			/pass urlIndex or url, not both/,
		);
		await assert.rejects(run(content, { responseId, urlIndex: 0, limit: 1_001 }), /limit is at most 1000/);
		await assert.rejects(
			run(content, { responseId, urlIndex: 0, findText: "x", offset: 1 }),
			/findText cannot be combined/,
		);
		const outOfRange = await run(content, { responseId, urlIndex: 9 });
		assert.match(outOfRange.output[0]!.text, /Index 9 is out of range/);
		const noMatch = await run(content, { responseId, url: "https://other.example" });
		assert.match(noMatch.output[0]!.text, /No stored URL matches/);
	});

	it("reaches the tool's installed name", () => {
		assert.equal(SEARCH_TOOL, "xmbshwll__web_search__tools__search");
		assert.equal(CONTENT_TOOL, "xmbshwll__web_search__tools__content");
	});
});

describe("ResponseCache", () => {
	it("keeps entries under fresh ids and evicts the oldest past its count limit", () => {
		const cache = new ResponseCache();
		const ids = Array.from({ length: MAX_STORED_RESPONSES + 1 }, (_, index) =>
			cache.put("search", [{ kind: "query", label: `q${index}`, text: "small" }]),
		);
		assert.equal(new Set(ids).size, ids.length);
		assert.equal(cache.size, MAX_STORED_RESPONSES);
		assert.equal(cache.get(ids[0]!), undefined);
		assert.equal(cache.get(ids[1]!)?.items[0]?.label, "q1");
		assert.equal(cache.get(ids.at(-1)!)?.items[0]?.label, `q${MAX_STORED_RESPONSES}`);
	});

	it("evicts the oldest entries past its character limit", () => {
		const cache = new ResponseCache();
		const big = "x".repeat(4_000_000);
		const first = cache.put("fetch", [{ kind: "url", label: "https://a.example", text: big }]);
		const second = cache.put("fetch", [{ kind: "url", label: "https://b.example", text: big }]);
		const third = cache.put("fetch", [{ kind: "url", label: "https://c.example", text: big }]);
		assert.equal(cache.get(first), undefined);
		assert.notEqual(cache.get(second), undefined);
		assert.notEqual(cache.get(third), undefined);
	});
});

describe("source_check tool", () => {
	it("formats and stores the artifact, and content reads it as JSON without a picker", async () => {
		const artifact = withClaimAssessment(
			buildResearchArtifact({
				query: "Pi Roam is an agentic OS",
				provider: "duckduckgo",
				results: [
					{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Pi Roam is an agentic operating system." },
				],
			}),
			["Pi Roam is an agentic OS"],
		);
		const tool = sourceCheckTool(runner({ sourceCheck: async () => ({ artifact }) }), 30_000);
		const reply = await run(tool, { claim: "Pi Roam is an agentic OS" });
		assert.match(reply.output[0]!.text, /^# Source check: Pi Roam is an agentic OS/);
		assert.match(reply.output[0]!.text, /\*\*Status:\*\* unclear/);
		assert.match(reply.output[0]!.text, /responseId "[^"]+"/);
		const { responseId } = reply.structuredOutput as { responseId: string; artifact: { type: string } };
		assert.equal((reply.structuredOutput as { artifact: { type: string } }).artifact.type, "research");
		assert.equal(SOURCE_CHECK_TOOL, "xmbshwll__web_search__tools__source_check");

		const content = contentTool(30_000);
		const sliced = await run(content, { responseId, offset: 0, limit: 120 });
		assert.equal((sliced.structuredOutput as { kind: string }).kind, "source_check");
		assert.match(sliced.output[0]!.text, /"type": "research"/);
		const found = await run(content, { responseId, findText: "agentic" });
		assert.equal((found.structuredOutput as { found: string }).found, "matches");
		await assert.rejects(run(content, { responseId, queryIndex: 0 }), /holds a source check; no picker/);
		await assert.rejects(run(content, { responseId, urlIndex: 0 }), /holds a source check; no picker/);
	});
});

describe("fetch tool additions", () => {
	it("passes prompt and model, and returns image blocks beside the text and in the structured output", async () => {
		let received: object | undefined;
		const image = { data: "iVBORw0KGgo=", mimeType: "image/png", width: 1, height: 1 };
		const tool = fetchTool(
			runner({
				fetch: async (args) => {
					received = args;
					return {
						pages: [
							{ url: "https://pi.dev/x.png", title: "x.png", content: "Image (image/png 1×1, 1 KB).", image },
						],
					};
				},
			}),
			30_000,
		);
		const reply = await run(tool, { url: "https://pi.dev/x.png", prompt: "What?", model: "gemini-3.6-flash" });
		assert.deepEqual(received, { urls: ["https://pi.dev/x.png"], prompt: "What?", model: "gemini-3.6-flash" });
		assert.equal(reply.output.length, 2);
		assert.equal((reply.output[1] as { type: string }).type, "image");
		assert.equal((reply.output[1] as unknown as { data: string }).data, image.data);
		const value = reply.structuredOutput as { urls: { image?: { mimeType: string } }[] };
		assert.equal(value.urls[0]!.image?.mimeType, "image/png");
	});
});
