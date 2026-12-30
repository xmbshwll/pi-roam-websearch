// Custom search providers from Settings JSON: validation, path reading, placeholder substitution in URL and body,
// API keys from the environment, and mapping/filtering results.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCustomSearchConfigs, readPath, searchCustom } from "../custom-search.ts";
import { json, withFetch } from "./fetch-stub.ts";

describe("parseCustomSearchConfigs", () => {
	it("reads a valid provider and defaults the method from whether a body is given", () => {
		const parsed = parseCustomSearchConfigs(
			JSON.stringify({
				myengine: {
					url: "https://api.example/search?q={query}",
					results: "data.hits",
					fields: { title: "name", url: "link", snippet: "desc" },
				},
				poster: {
					url: "https://api.example/search",
					body: { q: "{query}" },
					results: "hits",
					fields: { title: "t", url: "u" },
				},
			}),
		);
		assert.equal(parsed.myengine?.method, "GET");
		assert.equal(parsed.poster?.method, "POST");
		assert.deepEqual(parsed.myengine?.fields, { title: "name", url: "link", snippet: "desc" });
	});

	it("reads a blank document as none and refuses bad documents naming what is wrong", () => {
		assert.deepEqual(parseCustomSearchConfigs("   "), {});
		assert.throws(() => parseCustomSearchConfigs("{not json"), /not valid JSON/);
		assert.throws(() => parseCustomSearchConfigs("[]"), /JSON object/);
		assert.throws(
			() =>
				parseCustomSearchConfigs(
					JSON.stringify({ exa: { url: "https://x", results: "a", fields: { title: "t", url: "u" } } }),
				),
			/is a built-in provider's name/,
		);
		assert.throws(
			() =>
				parseCustomSearchConfigs(
					JSON.stringify({ x: { url: "", results: "a", fields: { title: "t", url: "u" } } }),
				),
			/url must be a non-empty URL/,
		);
		assert.throws(
			() =>
				parseCustomSearchConfigs(
					JSON.stringify({ x: { url: "https://x", results: "", fields: { title: "t", url: "u" } } }),
				),
			/dot path of the results array/,
		);
		assert.throws(
			() =>
				parseCustomSearchConfigs(JSON.stringify({ x: { url: "https://x", results: "a", fields: { title: "t" } } })),
			/needs title and url/,
		);
	});
});

describe("readPath", () => {
	it("walks object keys and array indices; undefined when a step is missing", () => {
		const value = { data: { results: [{ url: "u1" }, { url: "u2" }] } };
		assert.equal(readPath(value, "data.results.1.url"), "u2");
		assert.equal(readPath(value, "data.missing.path"), undefined);
		assert.equal(readPath(value, "data.results.0"), value.data.results[0]);
		assert.equal(readPath(null, "a"), undefined);
	});
});

describe("searchCustom", () => {
	const config = {
		url: "https://api.example/search",
		method: "POST" as const,
		headers: { "X-Tenant": "acme" },
		body: { query: "{query}", count: "{count}" },
		results: "data.hits",
		fields: { title: "name", url: "link", snippet: "desc" },
		apiKeyEnv: "CUSTOM_SEARCH_TEST_KEY",
	};

	it("substitutes placeholders, sends the environment's key as Bearer, and maps + filters results", async () => {
		process.env.CUSTOM_SEARCH_TEST_KEY = "secret-key-123";
		try {
			await withFetch(
				(call) => {
					assert.equal(call.url, "https://api.example/search");
					assert.equal(call.method, "POST");
					assert.equal(call.headers.get("authorization"), "Bearer secret-key-123");
					assert.equal(call.headers.get("x-tenant"), "acme");
					assert.deepEqual(JSON.parse(call.body ?? "{}"), { query: "pi roam", count: "10" });
					return json({
						data: {
							hits: [
								{ name: "Pi Roam", link: "https://pi.dev/roam", desc: "Agentic OS" },
								{ name: "Off domain", link: "https://other.example/x", desc: "dropped" },
								{ name: "No url" },
							],
						},
					});
				},
				async () => {
					const answer = await searchCustom("myengine", config, "pi roam", {
						numResults: 5,
						domainFilter: ["pi.dev"],
					});
					assert.deepEqual(answer.results, [
						{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Agentic OS" },
					]);
				},
			);
		} finally {
			delete process.env.CUSTOM_SEARCH_TEST_KEY;
		}
	});

	it("fails naming the environment variable when the key is missing, and encodes {query} in a GET URL", async () => {
		await assert.rejects(
			searchCustom("myengine", config, "q", { numResults: 5 }),
			/needs the environment variable CUSTOM_SEARCH_TEST_KEY/,
		);
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://api.example/search?q=pi%20roam%20%26%20more&count=3");
				assert.equal(call.method, "GET");
				return json({ results: [{ title: "T", url: "https://pi.dev/t", snippet: "" }] });
			},
			async () => {
				const answer = await searchCustom(
					"myengine",
					{
						url: "https://api.example/search?q={query}&count={count}",
						results: "results",
						fields: { title: "title", url: "url" },
					},
					"pi roam & more",
					{ numResults: 3 },
				);
				assert.deepEqual(answer.results, [{ title: "T", url: "https://pi.dev/t", snippet: "" }]);
			},
		);
	});
});
