// Searching with Pi model provider sign-ins: OpenAI Codex (Responses SSE with web_search) and Kimi Code (its coding
// search endpoint), their request shapes, parsing, error redaction, and the search engine's routing of them.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPiSearchProviderType, pickPiProviderModel } from "../provider-auth.ts";
import {
	codexAccountId,
	codexSearchBody,
	type PiSearchCredential,
	parseCodexResponse,
	searchKimiCoding,
	searchOpenAICodex,
} from "../provider-pi.ts";
import { providerReady, searchQuery } from "../search.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

function jwt(payload: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
	return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

const options = { numResults: 5 };

function sse(events: unknown[]): string {
	return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

describe("OpenAI Codex through a Pi sign-in", () => {
	it("reads the ChatGPT account id from the access token's JWT claims", () => {
		const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-123" } });
		assert.equal(codexAccountId(token), "acct-123");
		assert.equal(codexAccountId("not-a-jwt"), undefined);
		assert.equal(codexAccountId(jwt({ "https://api.openai.com/auth": {} })), undefined);
	});

	it("builds the Responses body with the hosted web_search tool and input text", () => {
		const body = codexSearchBody(
			"pi roam agents",
			{ ...options, domainFilter: ["pi.dev", "-spam.com"] },
			"gpt-5.6-luna",
		);
		assert.equal(body.model, "gpt-5.6-luna");
		assert.equal(body.stream, true);
		assert.equal(body.tool_choice, "required");
		assert.deepEqual(body.include, ["web_search_call.action.sources"]);
		assert.deepEqual(body.input, [{ role: "user", content: [{ type: "input_text", text: "pi roam agents" }] }]);
		assert.deepEqual(body.tools, [
			{ type: "web_search", filters: { allowed_domains: ["pi.dev"], blocked_domains: ["spam.com"] } },
		]);
	});

	it("posts with the bearer, account id, session id and model, and parses SSE citations and sources", async () => {
		const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-9" } });
		const stream = sse([
			{
				type: "response.output_item.done",
				item: {
					type: "web_search_call",
					action: { sources: [{ url: "https://example.com/a", title: "Source A" }] },
				},
			},
			{
				type: "response.output_item.done",
				item: {
					type: "message",
					content: [
						{
							type: "output_text",
							text: "The answer [1].",
							annotations: [
								{
									type: "url_citation",
									url: "https://example.com/b",
									title: "Source B",
									start_index: 0,
									end_index: 6,
								},
							],
						},
					],
				},
			},
			{ type: "response.completed", response: { id: "resp_1", output: [] } },
		]);
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://chatgpt.com/backend-api/codex/responses");
				assert.equal(call.method, "POST");
				assert.equal(call.headers.get("authorization"), `Bearer ${token}`);
				assert.equal(call.headers.get("chatgpt-account-id"), "acct-9");
				assert.equal(call.headers.get("openai-beta"), "responses=experimental");
				assert.equal(call.headers.get("originator"), "codex_cli_rs");
				assert.match(call.headers.get("session_id") ?? "", /^[0-9a-f-]{36}$/);
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.model, "gpt-5.6-luna");
				assert.equal(body.tools[0].type, "web_search");
				return text(stream, 200, { "content-type": "text/event-stream" });
			},
			async (calls) => {
				const answer = await searchOpenAICodex("what is new", options, {
					apiKey: token,
					model: "gpt-5.6-luna",
					headers: { "X-Provider": "pi" },
				});
				assert.equal(calls.length, 1);
				assert.equal(calls[0]!.headers.get("x-provider"), "pi");
				assert.equal(answer.answer, "The answer [1].");
				assert.deepEqual(
					answer.results.map((result) => [result.title, result.url]),
					[
						["Source B", "https://example.com/b"],
						["Source A", "https://example.com/a"],
					],
				);
			},
		);
	});

	it("throws the stream's terminal error and refuses an empty response", () => {
		assert.throws(
			() =>
				parseCodexResponse(
					sse([
						{ type: "error", error: { code: "quota", message: "out of quota" } },
						{ type: "response.failed", response: { error: null } },
					]),
				),
			/OpenAI Codex stream error \(quota\): out of quota/,
		);
		assert.throws(() => parseCodexResponse("nothing here"), /no parseable response output/);
		const empty = parseCodexResponse(
			sse([
				{
					type: "response.completed",
					response: { output: [{ type: "web_search_call", action: { sources: [] } }] },
				},
			]),
		);
		assert.equal(empty.webSearchCallSeen, true);
	});

	it("wraps HTTP errors with the token redacted", async () => {
		const secret = "sk-secret-token-value";
		await withFetch(
			() => text(`upstream said ${secret} is invalid`, 401),
			async () => {
				await assert.rejects(
					searchOpenAICodex("q", options, { apiKey: secret }),
					(error: Error) =>
						error.message.includes("401") &&
						!error.message.includes(secret) &&
						error.message.includes("[redacted]"),
				);
			},
		);
	});
});

describe("Kimi Code through a Pi sign-in", () => {
	it("posts the text query with the bearer and tool call id, maps and filters results", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.kimi.com/coding/v1/search");
				assert.equal(call.method, "POST");
				assert.equal(call.headers.get("authorization"), "Bearer kimi-token");
				assert.match(call.headers.get("x-msh-tool-call-id") ?? "", /^[0-9a-f-]{36}$/);
				assert.deepEqual(JSON.parse(call.body ?? "{}"), { text_query: "pi roam" });
				return json({
					search_results: [
						{ url: "https://pi.dev/a", title: "Pi A", snippet: "one" },
						{ url: "https://blocked.example/x", title: "Blocked", snippet: "two" },
						{ url: "https://other.example/y", title: "", snippet: "three" },
					],
				});
			},
			async () => {
				const answer = await searchKimiCoding(
					"pi roam",
					{ numResults: 2, domainFilter: ["-blocked.example"] },
					{ apiKey: "kimi-token" },
				);
				assert.deepEqual(answer.results, [
					{ title: "Pi A", url: "https://pi.dev/a", snippet: "one" },
					{ title: "https://other.example/y", url: "https://other.example/y", snippet: "three" },
				]);
			},
		);
	});

	it("reports an HTTP failure with the token redacted and rejects an empty list", async () => {
		const secret = "kimi-secret-value";
		await withFetch(
			() => text(`denied for ${secret}`, 403),
			async () => {
				await assert.rejects(
					searchKimiCoding("q", options, { apiKey: secret }),
					(error: Error) => error.message.includes("403") && !error.message.includes(secret),
				);
			},
		);
		await withFetch(
			() => json({ search_results: [] }),
			async () => {
				await assert.rejects(searchKimiCoding("q", options, { apiKey: "t" }), /returned no results/);
			},
		);
	});
});

describe("Pi sign-in provider selection", () => {
	it("recognizes the Pi provider types and prefers a Codex model from the listed rows", () => {
		assert.equal(isPiSearchProviderType("openai-codex"), true);
		assert.equal(isPiSearchProviderType("openai"), false);
		const rows = [
			{
				provider: "p1",
				name: "OpenAI Codex",
				providerName: "OpenAI Codex",
				models: [
					{
						model: "gpt-5.1-mini",
						name: "Mini",
						reasoning: false,
						contextWindow: 1,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
					{
						model: "gpt-5.6-luna",
						name: "Luna",
						reasoning: true,
						contextWindow: 1,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				],
			},
			{
				provider: "p2",
				name: "Kimi",
				providerName: "Kimi For Coding",
				models: [
					{
						model: "k3",
						name: "K3",
						reasoning: true,
						contextWindow: 1,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				],
			},
		] as unknown as Parameters<typeof pickPiProviderModel>[0];
		assert.equal(pickPiProviderModel(rows, "p1" as never, "openai-codex"), "gpt-5.6-luna");
		assert.equal(pickPiProviderModel(rows, "p2" as never, "kimi-coding"), "k3");
		assert.equal(pickPiProviderModel(rows, "missing" as never, "openai-codex"), undefined);
	});

	it("tells an unsigned session to sign in and routes a signed one through piAuth", async () => {
		const unsigned = await searchQuery("q", options, { provider: "openai-codex", searxngUrl: "", keys: {} });
		assert.match(unsigned.error ?? "", /needs a Pi sign-in: sign in under Settings → Models/);
		assert.equal(providerReady("kimi-coding", { provider: "auto", searxngUrl: "", keys: {} }).ready, false);

		const credential: PiSearchCredential = {
			apiKey: "tok",
			model: "gpt-5.6-luna",
			headers: {},
		};
		const events = sse([
			{
				type: "response.completed",
				response: {
					output: [
						{
							type: "message",
							content: [
								{
									type: "output_text",
									text: "Answer.",
									annotations: [{ type: "url_citation", url: "https://pi.dev/", title: "Pi" }],
								},
							],
						},
					],
				},
			},
		]);
		let authCalls = 0;
		await withFetch(
			(call) => {
				if (call.url === "https://chatgpt.com/backend-api/codex/responses") return text(events, 200);
				return text("down", 500);
			},
			async () => {
				const answer = await searchQuery("q", options, {
					provider: "auto",
					searxngUrl: "",
					keys: {},
					piProviders: ["openai-codex"],
					piAuth: async (type) => {
						authCalls++;
						assert.equal(type, "openai-codex");
						return credential;
					},
				});
				assert.equal(authCalls, 1);
				assert.equal(answer.provider, "openai-codex");
				assert.equal(answer.answer, "Answer.");
				assert.deepEqual(
					answer.results.map((result) => result.url),
					["https://pi.dev/"],
				);
			},
		);
	});
});
