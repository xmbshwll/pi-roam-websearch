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
import { CuratorSession } from "../contract.ts";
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

/** Waits for `check` to answer a value (polling every 10 ms, for about two seconds). */
async function waitFor<T>(check: () => T | undefined, what: string): Promise<T> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const value = check();
		if (value !== undefined) return value;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`timed out waiting for ${what}`);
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

	it("runs source_check and reads the stored artifact back through content", async () => {
		await withFetch(
			() => text(ddgHtml("Pi Roam", "https://pi.dev/roam")),
			async () => {
				const code = [
					'const check = await tools.xmbshwll__web_search__tools__source_check({ claim: "Pi Roam is an agentic OS", provider: "duckduckgo" });',
					'const more = await tools.xmbshwll__web_search__tools__content({ responseId: check.responseId, findText: "agentic" });',
					"return { status: check.artifact.claims[0].status, sources: check.artifact.sources.length, found: more.found, matches: more.matches.length };",
				].join("\n");
				h.respond([
					fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Checked.")]),
				]);
				const answer = await h.ask("Check this claim.", context);
				assert.equal(answer.status, "done");
				const result = scriptResult(h.results());
				assert.equal(result.status, "unclear");
				assert.equal(result.sources, 1);
				assert.equal(result.found, "matches");
				assert.equal(Number(result.matches) >= 1, true);
			},
		);
	});
	it("waits for a summary-review's curator approval, running an added search and returning the edited summary", async () => {
		await withFetch(
			() => text(ddgHtml("Pi Roam", "https://pi.dev/roam")),
			async () => {
				const code = [
					'const r = await tools.xmbshwll__web_search__tools__search({ query: "pi roam", provider: "duckduckgo", workflow: "summary-review" });',
					"return { summary: r.summary, review: r.review, edited: r.reviewEdited, results: r.queries[0].results.length, queries: r.queries.length };",
				].join("\n");
				h.respond([
					fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Reviewed.")]),
				]);
				const asking = h.ask("Review a search.", context);
				const curator = await t.host.get(CuratorSession, { session: h.session }, context);
				try {
					const draft = await waitFor(() => {
						const now = curator.draft?.value ?? null;
						return now?.status === "review" ? now : undefined;
					}, "curator review");
					assert.equal(draft.status, "review");
					await curator.addSearch({ query: "pi roam again", provider: "duckduckgo" }, context);
					const added = await waitFor(
						() => curator.draft?.value?.queries.find((query) => query.by === "person" && query.status === "done"),
						"added query answer",
					);
					await curator.setSelected({ queryId: added.id, index: 0, selected: false }, context);
					await curator.submit({ summary: "Person-approved summary." }, context);
				} finally {
					curator.release();
				}
				const answer = await asking;
				assert.equal(answer.status, "done");
				const result = scriptResult(h.results());
				assert.equal(result.review, "approved");
				assert.equal(result.summary, "Person-approved summary.");
				assert.equal(result.edited, true);
				assert.equal(result.results, 1);
				assert.equal(result.queries, 2);
			},
		);
	});
	it("opens the review pane for auto-summary by default and for source_check with summary-review", async () => {
		await withFetch(
			() => text(ddgHtml("Pi Roam", "https://pi.dev/roam")),
			async () => {
				const autoCode = [
					'const r = await tools.xmbshwll__web_search__tools__search({ query: "pi roam", provider: "duckduckgo", workflow: "auto-summary" });',
					"return { review: r.review, summary: r.summary };",
				].join("\n");
				h.respond([
					fauxAssistantMessage([fauxToolCall("codemode", { code: autoCode })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxText("Reviewed.")]),
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: [
									'const r = await tools.xmbshwll__web_search__tools__source_check({ claim: "Pi Roam is an agentic OS", provider: "duckduckgo", workflow: "summary-review" });',
									"return { review: r.review, summary: r.artifact.summary, rationale: r.artifact.claims[0].rationale, sources: r.artifact.sources.length };",
								].join("\n"),
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage([fauxText("Checked.")]),
				]);
				const automated = h.ask("Auto summarize.", context);
				const curator = await t.host.get(CuratorSession, { session: h.session }, context);
				try {
					await waitFor(() => {
						const now = curator.draft?.value ?? null;
						return now?.status === "review" ? now : undefined;
					}, "auto-summary review");
					await curator.submit({ summary: "Auto-reviewed summary." }, context);
				} finally {
					curator.release();
				}
				const autoAnswer = await automated;
				assert.equal(autoAnswer.status, "done");
				const autoResult = scriptResult(h.results());
				assert.equal(autoResult.review, "approved");
				assert.equal(autoResult.summary, "Auto-reviewed summary.");

				const checked = h.ask("Check a claim.", context);
				const claimCurator = await t.host.get(CuratorSession, { session: h.session }, context);
				try {
					await waitFor(() => {
						const now = claimCurator.draft?.value ?? null;
						return now?.status === "review" ? now : undefined;
					}, "source_check review");
					await claimCurator.submit({ summary: "Claim reviewed by person." }, context);
				} finally {
					claimCurator.release();
				}
				const claimAnswer = await checked;
				assert.equal(claimAnswer.status, "done");
				const claimResult = scriptResult([h.results().at(-1)!]);
				assert.equal(claimResult.review, "approved");
				assert.equal(claimResult.summary, "Claim reviewed by person.");
				assert.equal(claimResult.rationale, "Claim reviewed by person.");
				assert.equal(claimResult.sources, 1);
			},
		);
	});
});
