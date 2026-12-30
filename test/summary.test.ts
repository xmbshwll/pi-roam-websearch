// Summary workflows for search: the deterministic fallback, the prompt shape, and model-written summaries through
// Gemini or OpenAI with fallback to the deterministic one.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deterministicSummary, type SummaryQuery, summarizeSearch, summaryPrompt } from "../summary.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

const queries: SummaryQuery[] = [
	{
		query: "pi roam",
		provider: "exa",
		results: [
			{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "An agentic operating system." },
			{ title: "Docs", url: "https://pi.dev/docs", snippet: "Documentation." },
		],
	},
];

describe("deterministicSummary and summaryPrompt", () => {
	it("numbers results with short snippets and builds a prompt that asks for cited synthesis", () => {
		const summary = deterministicSummary(queries);
		assert.match(summary, /^Results for "pi roam":/);
		assert.match(summary, /1\. Pi Roam \(https:\/\/pi\.dev\/roam\) — An agentic operating system\./);
		assert.match(summary, /2\. Docs \(https:\/\/pi\.dev\/docs\) — Documentation\./);
		const prompt = summaryPrompt(queries);
		assert.match(prompt, /Cite the sources you rely on with their bracketed numbers/);
		assert.match(prompt, /\[1\] Pi Roam/);
		assert.match(prompt, /Query: pi roam/);
	});
});

describe("summarizeSearch", () => {
	it("falls back to the deterministic summary when no summary model is configured", async () => {
		const result = await summarizeSearch(queries, {});
		assert.equal(result.summaryBy, "deterministic");
		assert.match(result.summary, /Pi Roam/);
		assert.match(result.note ?? "", /no summary model key is configured/);
	});

	it("uses Gemini when a Gemini key is configured", async () => {
		await withFetch(
			(call) => {
				assert.equal(
					call.url,
					"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
				);
				assert.equal(call.headers.get("x-goog-api-key"), "gem-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.match(body.contents[0].parts[0].text, /\[1\] Pi Roam/);
				return json({ candidates: [{ content: { parts: [{ text: "Pi Roam is an agentic OS [1]." }] } }] });
			},
			async () => {
				const result = await summarizeSearch(queries, { geminiKey: "gem-key" });
				assert.equal(result.summaryBy, "gemini");
				assert.equal(result.summary, "Pi Roam is an agentic OS [1].");
				assert.equal(result.note, undefined);
			},
		);
	});

	it("falls back to OpenAI when Gemini fails, and sends the prompt without tools", async () => {
		await withFetch(
			(call) => {
				if (call.url.includes("generativelanguage")) return text("overloaded", 503);
				assert.equal(call.url, "https://api.openai.com/v1/responses");
				assert.equal(call.headers.get("authorization"), "Bearer oa-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.model, "gpt-6-luna");
				assert.match(body.input, /Write a concise, factual summary/);
				assert.equal(body.tools, undefined);
				return json({
					output: [{ type: "message", content: [{ type: "output_text", text: "OpenAI summary [1]." }] }],
				});
			},
			async () => {
				const result = await summarizeSearch(queries, { geminiKey: "gem-key", openaiKey: "oa-key" });
				assert.equal(result.summaryBy, "openai");
				assert.equal(result.summary, "OpenAI summary [1].");
				assert.equal(result.note, undefined);
			},
		);
	});

	it("uses the deterministic summary with a note when every configured model fails", async () => {
		await withFetch(
			() => text("down", 500),
			async () => {
				const result = await summarizeSearch(queries, { geminiKey: "gem-key", openaiKey: "oa-key" });
				assert.equal(result.summaryBy, "deterministic");
				assert.match(result.note ?? "", /Gemini summary failed.*OpenAI summary failed/);
			},
		);
	});
});
