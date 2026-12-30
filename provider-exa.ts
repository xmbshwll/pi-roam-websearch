// Exa: the Exa API with a key (`api.exa.ai/search`), or Exa's free MCP endpoint without one (`mcp.exa.ai/mcp`), which
// needs no account: the zero-config default of pi-web-access, carried over. Its MCP parsing, advanced-tool filter
// handling and result shaping follow pi-web-access (`exa.ts`, MIT, (c) Nico Bailon).

import { netFetch } from "./net.ts";
import {
	errorMessage,
	fetchJson,
	isAbortError,
	isRecord,
	recencyCutoff,
	SEARCH_TIMEOUT_MS,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withTimeout,
} from "./provider-kit.ts";

const EXA_API_BASE_URL = "https://api.exa.ai";
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";
const EXA_API_KEYS_URL = "https://dashboard.exa.ai/api-keys";
const EXA_MCP_ADVANCED_TOOL = "web_search_advanced_exa";
const EXA_MCP_BASIC_TOOL = "web_search_exa";
const EXA_MCP_RATE_LIMIT_RETRIES = 2;
const EXA_MCP_MAX_RETRY_WAIT_MS = 5_000;
const EXA_MCP_RETRY_JITTER_MS = 250;
const EXA_TIMEOUT_MS = 60_000;

type ExaItem = {
	title?: string;
	url?: string;
	text?: string;
	highlights?: unknown;
};

type McpParsedResult = { title: string; url: string; content: string };

/** Exa's free endpoint refused us; the message names how to add a key in Settings. */
export class ExaMcpRateLimitError extends Error {
	constructor() {
		super(
			"Exa's free search hit its rate limit. Try again later, or add an Exa API key in Settings → Web Search " +
				`(get one at ${EXA_API_KEYS_URL}).`,
		);
		this.name = "ExaMcpRateLimitError";
	}
}

/** Searches with an Exa API key when given, else through Exa's free MCP endpoint. */
export async function searchExa(
	query: string,
	options: SearchOptions,
	apiKey: string | undefined,
): Promise<SearchResponse> {
	return apiKey === undefined ? searchExaMcp(query, options) : searchExaApi(query, options, apiKey);
}

function domainArgs(domainFilter: readonly string[] | undefined): {
	includeDomains?: string[];
	excludeDomains?: string[];
} {
	if (!domainFilter?.length) return {};
	const includeDomains = domainFilter.filter((d) => !d.startsWith("-") && d.trim().length > 0).map((d) => d.trim());
	const excludeDomains = domainFilter
		.filter((d) => d.startsWith("-"))
		.map((d) => d.slice(1).trim())
		.filter(Boolean);
	return {
		...(includeDomains.length > 0 ? { includeDomains } : {}),
		...(excludeDomains.length > 0 ? { excludeDomains } : {}),
	};
}

function exaSearchArgs(query: string, options: SearchOptions): Record<string, unknown> {
	return {
		query,
		type: "auto",
		numResults: options.numResults,
		...domainArgs(options.domainFilter),
		...(options.recencyFilter === undefined
			? {}
			: { startPublishedDate: new Date(recencyCutoff(options.recencyFilter)).toISOString() }),
	};
}

function titleOf(item: { title?: string; url?: string }, index: number): string {
	if (item.title?.trim()) return item.title.trim();
	try {
		const hostname = item.url ? new URL(item.url).hostname : "";
		if (hostname) return hostname;
	} catch {
		// Fall through to the generic label.
	}
	return `Source ${index + 1}`;
}

function exaItemSnippet(item: ExaItem): string {
	const highlights = Array.isArray(item.highlights)
		? item.highlights.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
		: [];
	if (highlights.length > 0) return highlights.join(" ").replace(/\s+/g, " ").trim();
	if (typeof item.text === "string") return item.text.replace(/\s+/g, " ").trim().slice(0, 800);
	return "";
}

async function searchExaApi(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const { data } = await fetchJson(
		`${EXA_API_BASE_URL}/search`,
		{
			method: "POST",
			headers: {
				"x-api-key": apiKey,
				"Content-Type": "application/json",
				"x-exa-integration": "pi-roam-web-search",
			},
			body: JSON.stringify({ ...exaSearchArgs(query, options), contents: { highlights: true } }),
		},
		{ label: "Exa API", timeoutMs: EXA_TIMEOUT_MS, signal: options.signal, secret: apiKey },
	);
	const items = isRecord(data) && Array.isArray(data.results) ? (data.results as ExaItem[]) : [];
	const results: SearchResult[] = [];
	for (let index = 0; index < items.length && results.length < options.numResults; index++) {
		const item = items[index];
		if (!item?.url) continue;
		results.push({ title: titleOf(item, index), url: item.url, snippet: exaItemSnippet(item) });
	}
	return { results };
}

type McpRpcResponse = {
	result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean; _meta?: Record<string, unknown> };
	error?: { code?: number; message?: string };
};

/** Calls one tool of Exa's free MCP endpoint with JSON-RPC over HTTP; answers its text content. */
async function callExaMcp(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
	const body = JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: toolName, arguments: args },
	});
	const deadline = withTimeout(EXA_TIMEOUT_MS, signal);
	for (let retries = 0; ; retries++) {
		const response = await netFetch(`${EXA_MCP_URL}?tools=${toolName}`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"x-exa-source": "pi-roam-web-search",
			},
			body,
			signal: deadline,
		});
		if (response.status !== 429) {
			if (!response.ok) {
				const text = await response.text().catch(() => "");
				throw new Error(`Exa search error ${response.status}: ${text.slice(0, 300)}`);
			}
			return readMcpText(await response.text());
		}
		await response.body?.cancel().catch(() => undefined);
		const retryAfter = parseRetryAfterMs(response.headers.get("retry-after"));
		if (retries >= EXA_MCP_RATE_LIMIT_RETRIES || retryAfter === null || retryAfter > EXA_MCP_MAX_RETRY_WAIT_MS) {
			throw new ExaMcpRateLimitError();
		}
		await sleep(retryAfter + Math.random() * EXA_MCP_RETRY_JITTER_MS, deadline);
	}
}

function parseRetryAfterMs(value: string | null): number | null {
	if (value === null) return null;
	const seconds = Number(value.trim());
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const date = Date.parse(value);
	return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
		};
		if (signal.aborted) onAbort();
		else signal.addEventListener("abort", onAbort, { once: true });
	});
}

/** Reads the JSON-RPC answer: event-stream `data:` lines or one JSON body. */
function readMcpText(body: string): string {
	let parsed: McpRpcResponse | null = null;
	for (const line of body.split("\n")) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (!payload) continue;
		try {
			const candidate = JSON.parse(payload) as McpRpcResponse;
			if (candidate?.result || candidate?.error) {
				parsed = candidate;
				break;
			}
		} catch {
			// Not this line; maybe the next.
		}
	}
	if (!parsed) {
		try {
			const candidate = JSON.parse(body) as McpRpcResponse;
			if (candidate?.result || candidate?.error) parsed = candidate;
		} catch {
			// Reported below.
		}
	}
	if (!parsed) throw new Error("Exa search returned an empty response");
	if (parsed.error) {
		const code = typeof parsed.error.code === "number" ? ` ${parsed.error.code}` : "";
		throw new Error(`Exa search error${code}: ${parsed.error.message || "Unknown error"}`);
	}
	// The free endpoint answers some rate limits with HTTP 200 and this flag, not a 429.
	if (parsed.result?._meta?.["ai.exa/rateLimited"] === true) throw new ExaMcpRateLimitError();
	const text = parsed.result?.content
		?.find((item) => item.type === "text" && typeof item.text === "string" && item.text.trim().length > 0)
		?.text?.trim();
	if (parsed.result?.isError) throw new Error(text || "Exa search returned an error");
	if (!text) throw new Error("Exa search returned empty content");
	return text;
}

/** Parses the text blocks `web_search_exa` answers: `Title:`, `URL:` and `Text:` or `Highlights:` blocks. */
function parseMcpResults(text: string): McpParsedResult[] | null {
	const blocks = text.split(/(?=^Title: )/m).filter((block) => block.trim().length > 0);
	const parsed = blocks
		.map((block) => {
			const title = block.match(/^Title: (.+)/m)?.[1]?.trim() ?? "";
			const url = block.match(/^URL: (.+)/m)?.[1]?.trim() ?? "";
			let content = "";
			const textStart = block.indexOf("\nText: ");
			if (textStart >= 0) {
				content = block.slice(textStart + 7).trim();
			} else {
				const hlMatch = block.match(/\nHighlights:\s*\n/);
				if (hlMatch?.index !== undefined) content = block.slice(hlMatch.index + hlMatch[0].length).trim();
			}
			content = content.replace(/\n---\s*$/, "").trim();
			return { title, url, content };
		})
		.filter((result) => result.url.length > 0);
	return parsed.length > 0 ? parsed : null;
}

function parseJsonResults(text: string): ExaItem[] | null {
	try {
		const parsed = JSON.parse(text) as { results?: unknown };
		return Array.isArray(parsed.results) ? (parsed.results as ExaItem[]) : null;
	} catch {
		return null;
	}
}

function fromMcpText(text: string, numResults: number): SearchResponse {
	const jsonItems = parseJsonResults(text);
	if (jsonItems) {
		const results: SearchResult[] = [];
		for (let index = 0; index < jsonItems.length && results.length < numResults; index++) {
			const item = jsonItems[index];
			if (!item?.url) continue;
			results.push({ title: titleOf(item, index), url: item.url, snippet: exaItemSnippet(item) });
		}
		return { results };
	}
	const parsed = parseMcpResults(text);
	if (!parsed) throw new Error(`Exa search returned no parseable results: ${text.trim().slice(0, 200)}`);
	return {
		results: parsed.slice(0, numResults).map((item, index) => ({
			title: item.title || titleOf(item, index),
			url: item.url,
			snippet: item.content.replace(/\s+/g, " ").trim().slice(0, 800),
		})),
	};
}

/** The keyword form of the basic tool: the query plus site and recency terms, which it understands in text. */
function buildMcpQuery(query: string, options: SearchOptions): string {
	const parts = [query];
	for (const raw of options.domainFilter ?? []) {
		const entry = raw.trim();
		if (!entry) continue;
		parts.push(entry.startsWith("-") ? `-site:${entry.slice(1).trim()}` : `site:${entry}`);
	}
	if (options.recencyFilter) {
		const now = new Date();
		switch (options.recencyFilter) {
			case "day":
				parts.push("past 24 hours");
				break;
			case "week":
				parts.push("past week");
				break;
			case "month":
				parts.push(`${now.toLocaleString("en", { month: "long" })} ${now.getFullYear()}`);
				break;
			case "year":
				parts.push(String(now.getFullYear()));
				break;
		}
	}
	return parts.join(" ");
}

async function searchExaMcp(query: string, options: SearchOptions): Promise<SearchResponse> {
	const basicArgs = { query: buildMcpQuery(query, options), numResults: options.numResults };
	const filtered = (options.domainFilter?.length ?? 0) > 0 || options.recencyFilter !== undefined;
	if (!filtered) {
		const text = await callExaMcp(EXA_MCP_BASIC_TOOL, basicArgs, options.signal);
		return fromMcpText(text, options.numResults);
	}
	// The advanced tool honors the filters; not every deployment exposes it, so fall back to the basic one, whose
	// query already carries the filters as text.
	try {
		const text = await callExaMcp(
			EXA_MCP_ADVANCED_TOOL,
			{ ...exaSearchArgs(query, options), enableHighlights: true, textMaxCharacters: 3000 },
			options.signal,
		);
		return fromMcpText(text, options.numResults);
	} catch (err) {
		if (err instanceof ExaMcpRateLimitError || isAbortError(err, options.signal)) throw err;
		const text = await callExaMcp(EXA_MCP_BASIC_TOOL, basicArgs, options.signal);
		return fromMcpText(text, options.numResults);
	}
}

/** The longest a provider error may be before it is cut, so one provider's failure stays readable. */
export function shortProviderError(err: unknown): string {
	return errorMessage(err).slice(0, 400);
}

export { EXA_API_KEYS_URL, EXA_TIMEOUT_MS, SEARCH_TIMEOUT_MS as EXA_SEARCH_TIMEOUT_MS };
