// The agent's side end to end: a real Pi server (all built-ins and this plugin) with a session's worker driven by a
// faux model, running code-mode scripts that call the search, fetch and content tools. The network is stubbed here: the
// tools themselves run in the worker and their search and fetch run on the server, against the plugin's own facets.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import {
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { text, withFetch } from "./fetch-stub.ts";
import { copyPlugin, removePlugin } from "./temp-plugin.ts";

let plugin: string;
let t: TestServer;
let h: TestHarness;
beforeEach(async () => {
	plugin = await copyPlugin();
	t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
	h = await testHarness(t, { plugins: [plugin] }, context);
});
afterEach(async () => {
	try {
		await h?.close(context);
	} finally {
		await t?.close(context);
		await removePlugin(plugin);
	}
});

function scriptResult(results: readonly { text: string }[]): Record<string, unknown> {
	const first = results[0]?.text ?? "";
	const start = first.indexOf("{");
	assert.notEqual(start, -1, `no JSON result in: ${first.slice(0, 400)}`);
	return JSON.parse(first.slice(start)) as Record<string, unknown>;
}

function ddgHtml(title: string, url: string): string {
	return `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=${encodeURIComponent(url)}">${title}</a><div class="result__snippet">A snippet about Pi Roam.</div></div>`;
}

describe("a session's web search tools", () => {
	it("searches the web, fetches a page and pages through it from code-mode scripts", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				if (url.hostname === "html.duckduckgo.com") return text(ddgHtml("Pi Roam", "https://pi.dev/roam"));
				if (url.hostname === "93.184.216.34") {
					return text(
						"<html><head><title>Test Page</title></head><body><article><h1>Test Page</h1><p>" +
							"This page talks about Pi Roam and its plugins at length so the extractor keeps it as an article. ".repeat(
								8,
							) +
							"</p></article></body></html>",
						200,
						{ "content-type": "text/html" },
					);
				}
				throw new Error(`unexpected fetch: ${call.url}`);
			},
			async () => {
				const code = [
					'const search = await tools.xmbshwll__web_search__tools__search({ query: "pi roam", provider: "duckduckgo" });',
					'const page = await tools.xmbshwll__web_search__tools__fetch({ url: "https://93.184.216.34/page" });',
					"const more = await tools.xmbshwll__web_search__tools__content({ responseId: page.responseId, urlIndex: 0, offset: 0, limit: 120 });",
					"return { provider: search.queries[0].provider, first: search.queries[0].results[0].url, title: page.urls[0].title, found: more.found, excerpt: more.text.slice(0, 80) };",
				].join("\n");
				h.respond([
					fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Searched and read.")]),
				]);
				const answer = await h.ask("Search for Pi Roam and read a page.", context);
				assert.equal(answer.status, "done");
				const result = scriptResult(h.results());
				assert.equal(result.provider, "duckduckgo");
				assert.equal(result.first, "https://pi.dev/roam");
				assert.equal(result.title, "Test Page");
				assert.equal(result.found, "slice");
				assert.match(String(result.excerpt), /This page talks about/);
			},
		);
	});

	it("refuses loopback URLs from the fetch tool with the guard's message, as data the model reads", async () => {
		await withFetch(
			() => {
				throw new Error("no request expected");
			},
			async (calls) => {
				const code =
					'const page = await tools.xmbshwll__web_search__tools__fetch({ url: "http://localhost:9/secret" }); return { error: page.urls[0].error, content: page.urls[0].content };';
				h.respond([
					fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Refused.")]),
				]);
				const answer = await h.ask("Read this local URL.", context);
				assert.equal(answer.status, "done");
				const result = scriptResult(h.results());
				assert.match(String(result.error), /Blocked internal hostname: localhost/);
				assert.equal(result.content, "");
				assert.equal(calls.length, 0);
			},
		);
	});
});
