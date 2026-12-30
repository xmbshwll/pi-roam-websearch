#!/usr/bin/env node
// Standalone MCP server (stdio, newline-delimited JSON-RPC) so other agents — Claude Code, Codex, Cursor — can use
// the same web tools: `web_search`, `fetch_content`, `get_search_content` and `source_check`. It has no Pi Roam host:
// configuration comes from environment variables (API keys such as OPENAI_API_KEY, GEMINI_API_KEY, BRAVE_API_KEY,
// SEARXNG_BASE_URL, WEB_SEARCH_PROVIDER, WEB_SEARCH_PROXY, …), the network work uses the same pure modules as the
// plugin, and full answers are kept in process memory by responseId. Local file paths are refused unless
// PI_ROAM_MCP_ALLOW_LOCAL=1. Run: `node mcp.ts` or install the package and run `pi-roam-web-search-mcp`.

import { createInterface } from "node:readline";
import { ResponseCache, type StoredItem } from "./cache.ts";
import { parseCustomSearchConfigs } from "./custom-search.ts";
import { type FetchedPage, fetchPage } from "./extract.ts";
import { hasAdcCredentials } from "./gemini-adc.ts";
import { configureNet, validProxyUrl } from "./net.ts";
import { KEYED_PROVIDERS, type KeyedProvider, PROVIDER_TITLES } from "./provider-meta.ts";
import type { SearchKeys } from "./search.ts";
import { searchQueries } from "./search.ts";
import { buildResearchArtifact, formatSourceCheck, withClaimAssessment } from "./source-check.ts";

const VERSION = "0.2.0";
const cache = new ResponseCache();

const KEY_ENV: Record<KeyedProvider, string> = {
	exa: "EXA_API_KEY",
	brave: "BRAVE_API_KEY",
	tavily: "TAVILY_API_KEY",
	perplexity: "PERPLEXITY_API_KEY",
	jina: "JINA_API_KEY",
	firecrawl: "FIRECRAWL_API_KEY",
	openai: "OPENAI_API_KEY",
	gemini: "GEMINI_API_KEY",
	xai: "XAI_API_KEY",
	mistral: "MISTRAL_API_KEY",
	deepseek: "DEEPSEEK_API_KEY",
	ollama: "OLLAMA_API_KEY",
	kagi: "KAGI_API_KEY",
	bocha: "BOCHA_API_KEY",
	valyu: "VALYU_API_KEY",
	you: "YDC_API_KEY",
	linkup: "LINKUP_API_KEY",
	parallel: "PARALLEL_API_KEY",
	anysearch: "ANYSEARCH_API_KEY",
	keenable: "KEENABLE_API_KEY",
	ceramic: "CERAMIC_API_KEY",
	tinyfish: "TINYFISH_API_KEY",
	searchinfinity: "SEARCHINFINITY_API_KEY",
	querit: "QUERIT_API_KEY",
	degoog: "DEGOOG_API_KEY",
	ninerouter: "NINEROUTER_API_KEY",
	cloudflare: "CLOUDFLARE_API_KEY",
	tabstack: "TABSTACK_API_KEY",
	zai: "ZAI_API_KEY",
	baizhi: "BAIZHI_API_KEY",
};

function keysFromEnv(): SearchKeys {
	const keys: SearchKeys = {};
	for (const provider of KEYED_PROVIDERS) {
		const value = process.env[KEY_ENV[provider]];
		if (value !== undefined && value.trim() !== "") keys[provider] = value.trim();
	}
	return keys;
}

function customFromEnv(): ReturnType<typeof parseCustomSearchConfigs> {
	const text = process.env.CUSTOM_SEARCH_PROVIDERS ?? "";
	if (text.trim() === "") return {};
	try {
		return parseCustomSearchConfigs(text);
	} catch (err) {
		process.stderr.write(
			`pi-roam-web-search-mcp: CUSTOM_SEARCH_PROVIDERS ignored: ${err instanceof Error ? err.message : String(err)}\n`,
		);
		return {};
	}
}

function configureFromEnv(): void {
	const proxy = process.env.WEB_SEARCH_PROXY ?? "";
	if (validProxyUrl(proxy)) configureNet({ proxy });
	const ranges = (process.env.SSRF_ALLOW_RANGES ?? "").split(/[\s,]+/).filter((entry) => entry !== "");
	if (ranges.length > 0) configureNet({ allowRanges: ranges });
}

function engineConfig() {
	const provider = process.env.WEB_SEARCH_PROVIDER ?? "auto";
	const custom = customFromEnv();
	return {
		provider: (provider === "" ? "auto" : provider) as never,
		searxngUrl: process.env.SEARXNG_BASE_URL ?? "",
		keys: keysFromEnv(),
		geminiAdc: hasAdcCredentials(),
		degoogUrl: process.env.DEGOOG_URL ?? "",
		ninerouterUrl: process.env.NINEROUTER_BASE_URL ?? "",
		cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? "",
		custom: custom as never,
	};
}

const str = (description: string) => ({ type: "string", description });
const int = (description: string) => ({ type: "integer", description });

const TOOLS = [
	{
		name: "web_search",
		description:
			"Searches the web across providers (auto: SearXNG, Exa free or keyed, OpenAI, Brave, Tavily, Perplexity, Gemini, Jina, Firecrawl, DuckDuckGo; or name one). Answers the provider, results, an answer when the provider wrote one, a summary when workflow is auto-summary/summary-review, and a responseId for get_search_content.",
		inputSchema: {
			type: "object",
			properties: {
				query: str("One search query."),
				queries: { type: "array", items: { type: "string" }, description: "Several queries, at most five." },
				provider: str("A provider name or auto."),
				numResults: int("Results per query, 5 by default, at most 20."),
				recencyFilter: { type: "string", enum: ["day", "week", "month", "year"] },
				domainFilter: {
					type: "array",
					items: { type: "string" },
					description: "Domains; prefix with - to exclude.",
				},
				model: str("Model override for OpenAI, xAI, Mistral or Gemini."),
				workflow: { type: "string", enum: ["none", "auto-summary", "summary-review"] },
			},
		},
	},
	{
		name: "fetch_content",
		description:
			"Reads up to five URLs: HTML as Markdown, text/JSON as is, PDFs as text, images as base64, GitHub repos/files/issues, YouTube transcripts (or Gemini's answer with a prompt), and local files when PI_ROAM_MCP_ALLOW_LOCAL=1. Answers text and a responseId for get_search_content.",
		inputSchema: {
			type: "object",
			properties: {
				url: str("One http(s) URL."),
				urls: { type: "array", items: { type: "string" }, description: "Up to five URLs." },
				mode: { type: "string", enum: ["readable", "raw"] },
				prompt: str("A question about a YouTube video or local video (needs a Gemini key or ADC)."),
				model: str("A Gemini model id for prompt."),
				timestamp: str('Extract frame(s) at a time or range ("1:23", "1:23:45", "23:41-25:00").'),
				frames: { type: "integer", description: "Frames to extract (1-12)." },
			},
		},
	},
	{
		name: "get_search_content",
		description:
			"Reads a stored search, fetch or source_check answer by responseId: list items, a slice with offset/limit, or findText matches.",
		inputSchema: {
			type: "object",
			properties: {
				responseId: str("The responseId web_search, fetch_content or source_check answered."),
				queryIndex: int("Pick a stored query by index."),
				urlIndex: int("Pick a stored URL by index."),
				offset: int("Start character; 0 by default."),
				limit: int("Characters to return."),
				findText: str("Find this text instead of a slice."),
				findMode: { type: "string", enum: ["case-insensitive", "exact"] },
			},
			required: ["responseId"],
		},
	},
	{
		name: "source_check",
		description:
			"Gathers evidence for a claim: up to eight queries, at most 20 sources, optional reading of the top five pages, returns a research artifact (sources, passages with offsets and hashes, unclear/missing-evidence assessment) and a responseId for the full JSON.",
		inputSchema: {
			type: "object",
			properties: {
				claim: str("The assertion to gather evidence for."),
				queries: { type: "array", items: { type: "string" } },
				numResults: int("Results per query."),
				fetchContent: { type: "boolean", description: "Read the top five pages." },
				recencyFilter: { type: "string", enum: ["day", "week", "month", "year"] },
				domainFilter: { type: "array", items: { type: "string" } },
				provider: str("A provider name or auto."),
			},
			required: ["claim"],
		},
	},
];

type Json = Record<string, unknown>;

function oneOrMany(single: unknown, many: unknown, what: string): string[] {
	if (single !== undefined && many !== undefined) throw new Error(`pass ${what} or ${what}s, not both`);
	const list = single !== undefined ? [single] : Array.isArray(many) ? many : [];
	if (list.length === 0) throw new Error(`pass ${what} or ${what}s`);
	if (list.length > 5) throw new Error(`at most five ${what}s`);
	return list.map((entry) => {
		if (typeof entry !== "string" || entry.trim() === "") throw new Error(`a ${what} is blank`);
		return entry.trim();
	});
}

function fit(text: string, budget: number): string {
	if (text.length <= budget) return text;
	const notice = "\n\n[…cut; read the rest with get_search_content]";
	return text.slice(0, Math.max(0, budget - notice.length)) + notice;
}

async function webSearch(args: Json): Promise<Json> {
	const queries = oneOrMany(args.query, args.queries, "query");
	const options = {
		numResults: typeof args.numResults === "number" ? args.numResults : 5,
		...(typeof args.recencyFilter === "string" ? { recencyFilter: args.recencyFilter as never } : {}),
		...(Array.isArray(args.domainFilter) ? { domainFilter: args.domainFilter as string[] } : {}),
		...(typeof args.model === "string" ? { model: args.model } : {}),
	};
	const answers = await searchQueries(
		queries,
		options,
		engineConfig(),
		typeof args.provider === "string" ? args.provider : undefined,
	);
	const stored: StoredItem[] = answers.map((answer) => ({
		kind: "query",
		label: answer.query,
		text:
			answer.error !== undefined && answer.results.length === 0
				? ""
				: [
						answer.provider === undefined ? "" : `Provider: ${answer.provider}`,
						...(answer.answer === undefined ? [] : ["", "Answer:", answer.answer]),
						...answer.results.flatMap((result, index) => [
							"",
							`${index + 1}. ${result.title}`,
							`   ${result.url}`,
							...(result.snippet === "" ? [] : [`   ${result.snippet}`]),
						]),
					]
						.join("\n")
						.trim(),
		...(answer.error === undefined ? {} : { error: answer.error }),
	}));
	const responseId = cache.put("search", stored);
	const lines: string[] = [];
	let summary: string | undefined;
	let summaryBy: string | undefined;
	if (args.workflow === "auto-summary" || args.workflow === "summary-review") {
		const { summarizeSearch } = await import("./summary.ts");
		const result = await summarizeSearch(answers, {
			...(keysFromEnv().gemini === undefined ? {} : { geminiKey: keysFromEnv().gemini }),
			...(keysFromEnv().openai === undefined ? {} : { openaiKey: keysFromEnv().openai }),
			geminiAdc: hasAdcCredentials(),
		});
		summary = result.summary;
		summaryBy = result.summaryBy;
		lines.push(`Summary (${result.summaryBy}):`, result.summary, "");
	}
	for (const answer of answers) {
		if (answer.error !== undefined && answer.results.length === 0) {
			lines.push(`Search "${answer.query}" failed: ${answer.error}`, "");
			continue;
		}
		const title =
			answer.provider === undefined
				? ""
				: ` · ${PROVIDER_TITLES[answer.provider as keyof typeof PROVIDER_TITLES] ?? answer.provider}`;
		lines.push(`"${answer.query}"${title} — ${answer.results.length} result(s)`);
		if (answer.answer !== undefined && answer.answer.trim() !== "") lines.push("", "Answer:", answer.answer.trim());
		answer.results.forEach((result, index) => {
			lines.push("", `${index + 1}. ${result.title}`, `   ${result.url}`);
			if (result.snippet !== "") lines.push(`   ${result.snippet}`);
		});
		lines.push("");
	}
	lines.push(
		`responseId: ${responseId} — call get_search_content({ responseId: "${responseId}", queryIndex: 0 }) for the full stored results.`,
	);
	return {
		content: [{ type: "text", text: fit(lines.join("\n"), 30_000) }],
		structuredContent: {
			responseId,
			queries: answers,
			...(summary === undefined ? {} : { summary, summaryBy }),
		},
	};
}

async function fetchContent(args: Json): Promise<Json> {
	const urls = oneOrMany(args.url, args.urls, "url");
	const keys = keysFromEnv();
	const pages: FetchedPage[] = [];
	for (const url of urls) {
		pages.push(
			await fetchPage(url, {
				mode: args.mode === "raw" ? "raw" : "readable",
				...(typeof args.prompt === "string" ? { prompt: args.prompt } : {}),
				...(typeof args.model === "string" ? { model: args.model } : {}),
				...(typeof args.timestamp === "string" ? { timestamp: args.timestamp } : {}),
				...(typeof args.frames === "number" ? { frames: args.frames } : {}),
				...(keys.gemini === undefined ? {} : { geminiKey: keys.gemini }),
				geminiAdc: hasAdcCredentials(),
				allowLocal: process.env.PI_ROAM_MCP_ALLOW_LOCAL === "1",
				...(process.env.GITHUB_TOKEN === undefined ? {} : { githubToken: process.env.GITHUB_TOKEN }),
			}),
		);
	}
	const responseId = cache.put(
		"fetch",
		pages.map((page) => ({
			kind: "url",
			label: page.url,
			text: page.content,
			...(page.error === undefined ? {} : { error: page.error }),
		})),
	);
	const lines: string[] = [];
	const blocks: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
	for (const [index, page] of pages.entries()) {
		if (page.error !== undefined) {
			lines.push(`[${index}] ${page.url}`, `Fetch failed: ${page.error}`, "");
			continue;
		}
		lines.push(`[${index}] ${page.title === "" ? page.url : `${page.title}\n${page.url}`}`, "", page.content, "");
		if (page.image !== undefined)
			blocks.push({ type: "image", data: page.image.data, mimeType: page.image.mimeType });
	}
	lines.push(
		`responseId: ${responseId} — call get_search_content({ responseId: "${responseId}", urlIndex: 0, offset: N }) for more.`,
	);
	blocks.unshift({ type: "text", text: fit(lines.join("\n"), 30_000) });
	return {
		content: blocks,
		structuredContent: { responseId, urls: pages },
	};
}

function getSearchContent(args: Json): Json {
	const responseId = typeof args.responseId === "string" ? args.responseId : "";
	const stored = cache.get(responseId);
	if (stored === undefined) {
		return { content: [{ type: "text", text: `No stored results for responseId "${responseId}".` }], isError: true };
	}
	const items = stored.items;
	const queryIndex = typeof args.queryIndex === "number" ? args.queryIndex : undefined;
	const urlIndex = typeof args.urlIndex === "number" ? args.urlIndex : undefined;
	const index =
		stored.kind === "search" ? queryIndex : stored.kind === "fetch" ? urlIndex : items.length === 1 ? 0 : undefined;
	if (index === undefined) {
		const listing = items.map((item, at) => `[${at}] ${item.label} — ${item.text.length} characters`).join("\n");
		return {
			content: [
				{
					type: "text",
					text: `responseId "${responseId}" holds ${items.length} items:\n${listing}\nPass ${stored.kind === "search" ? "queryIndex" : "urlIndex"} to read one.`,
				},
			],
			structuredContent: {
				responseId,
				kind: stored.kind,
				items: items.map((item, at) => ({ index: at, label: item.label, chars: item.text.length })),
			},
		};
	}
	const item = items[index];
	if (item === undefined)
		return { content: [{ type: "text", text: `Index ${index} is out of range.` }], isError: true };
	if (typeof args.findText === "string" && args.findText !== "") {
		const exact = args.findMode === "exact";
		const haystack = exact ? item.text : item.text.toLowerCase();
		const needle = exact ? args.findText : args.findText.toLowerCase();
		const matches: Array<{ offset: number; excerpt: string }> = [];
		let from = 0;
		while (matches.length < 20) {
			const at = haystack.indexOf(needle, from);
			if (at < 0) break;
			matches.push({
				offset: at,
				excerpt: item.text
					.slice(Math.max(0, at - 120), Math.min(item.text.length, at + needle.length + 120))
					.replace(/\s+/g, " ")
					.trim(),
			});
			from = at + Math.max(1, needle.length);
		}
		const text =
			matches.length === 0
				? `No matches for "${args.findText}".`
				: matches.map((match) => `@${match.offset}: …${match.excerpt}…`).join("\n");
		return { content: [{ type: "text", text }], structuredContent: { responseId, matches } };
	}
	const offset = typeof args.offset === "number" ? Math.max(0, args.offset) : 0;
	const limit = typeof args.limit === "number" ? Math.min(args.limit, 30_000) : 30_000;
	const total = item.text.length;
	if (offset > total)
		return {
			content: [{ type: "text", text: `Offset ${offset} is past the end (${total} characters).` }],
			isError: true,
		};
	const end = Math.min(total, offset + limit);
	const text = item.text.slice(offset, end);
	const more = end < total ? `\n\n[More: offset ${end}]` : "";
	return {
		content: [
			{
				type: "text",
				text: `[${index}] ${item.label} — characters ${offset}–${end} of ${total}${item.error === undefined ? "" : `\nNote: ${item.error}`}\n\n${text}${more}`,
			},
		],
		structuredContent: { responseId, item: index, label: item.label, offset, total, more: end < total, text },
	};
}

async function sourceCheck(args: Json): Promise<Json> {
	const claim = typeof args.claim === "string" ? args.claim.trim() : "";
	if (claim === "") throw new Error("source_check needs a claim");
	const queries = (
		Array.isArray(args.queries) && args.queries.length > 0 ? (args.queries as string[]) : [claim]
	).slice(0, 8);
	const answers = await searchQueries(
		queries,
		{
			numResults: typeof args.numResults === "number" ? args.numResults : 5,
			...(typeof args.recencyFilter === "string" ? { recencyFilter: args.recencyFilter as never } : {}),
			...(Array.isArray(args.domainFilter) ? { domainFilter: args.domainFilter as string[] } : {}),
		},
		engineConfig(),
		typeof args.provider === "string" ? args.provider : undefined,
	);
	const results: Array<{ title: string; url: string; snippet: string; rank: number }> = [];
	const errors: Array<{ query: string; error: string }> = [];
	const seen = new Set<string>();
	for (const answer of answers) {
		if (answer.error !== undefined) errors.push({ query: answer.query, error: answer.error });
		for (const result of answer.results) {
			if (seen.has(result.url)) continue;
			seen.add(result.url);
			results.push({ ...result, rank: results.length + 1 });
			if (results.length >= 20) break;
		}
	}
	const fetched: FetchedPage[] = [];
	if (args.fetchContent === true && results.length > 0) {
		for (const result of results.slice(0, 5)) {
			fetched.push(
				await fetchPage(result.url, {
					...(process.env.GITHUB_TOKEN === undefined ? {} : { githubToken: process.env.GITHUB_TOKEN }),
				}),
			);
		}
	}
	const providerUsed = answers.find((answer) => answer.provider !== undefined)?.provider;
	const artifact = withClaimAssessment(
		buildResearchArtifact({
			query: claim,
			...(providerUsed === undefined ? {} : { provider: providerUsed }),
			results,
			fetched,
			...(typeof args.recencyFilter === "string" ? { recency: args.recencyFilter as never } : {}),
			...(Array.isArray(args.domainFilter) ? { domainFilter: args.domainFilter as string[] } : {}),
			errors,
		}),
		[claim],
	);
	const responseId = cache.put("source_check", [
		{ kind: "claim", label: claim, text: JSON.stringify(artifact, null, 2) },
	]);
	const text = formatSourceCheck(artifact, { responseId, contentTool: "get_search_content" });
	return {
		content: [{ type: "text", text: fit(text, 30_000) }],
		structuredContent: { responseId, artifact },
	};
}

async function callTool(name: string, args: Json): Promise<Json> {
	try {
		configureFromEnv();
		switch (name) {
			case "web_search":
				return await webSearch(args);
			case "fetch_content":
				return await fetchContent(args);
			case "get_search_content":
				return getSearchContent(args);
			case "source_check":
				return await sourceCheck(args);
			default:
				return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
		}
	} catch (err) {
		return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
	}
}

function send(message: Json): void {
	process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handle(message: Json): Promise<void> {
	const id = message.id;
	const method = typeof message.method === "string" ? message.method : "";
	const params = typeof message.params === "object" && message.params !== null ? (message.params as Json) : {};
	if (method === "initialize") {
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2024-11-05",
				capabilities: { tools: { listChanged: false } },
				serverInfo: { name: "pi-roam-web-search", version: VERSION },
			},
		});
		return;
	}
	if (method.startsWith("notifications/")) return;
	if (method === "ping") {
		send({ jsonrpc: "2.0", id, result: {} });
		return;
	}
	if (method === "tools/list") {
		send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
		return;
	}
	if (method === "tools/call") {
		const name = typeof params.name === "string" ? params.name : "";
		const args = typeof params.arguments === "object" && params.arguments !== null ? (params.arguments as Json) : {};
		const result = await callTool(name, args);
		send({ jsonrpc: "2.0", id, result });
		return;
	}
	if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
}

const input = createInterface({ input: process.stdin, terminal: false });
input.on("line", (line) => {
	const trimmed = line.trim();
	if (trimmed === "") return;
	let message: Json;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not an object");
		message = parsed as Json;
	} catch {
		send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		return;
	}
	void handle(message).catch((err: unknown) => {
		if (message.id !== undefined) {
			send({
				jsonrpc: "2.0",
				id: message.id,
				error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
			});
		}
	});
});
process.stderr.write(`pi-roam-web-search-mcp ${VERSION} ready on stdio\n`);
