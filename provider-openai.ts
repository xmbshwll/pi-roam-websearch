// OpenAI and xAI search through their Responses APIs' hosted `web_search` tool, with an API key from Settings. One
// shared request/parse path: the model's answer is `answer`; its URL citations and the `web_search_call` sources are
// `results`. Shaped after pi-web-access's `openai-search.ts` and `xai-search.ts` (MIT, (c) Nico Bailon); the Pi
// sign-in (Codex subscription) and gateway credential paths are not carried: API keys in Settings authenticate here.

import {
	domainFilters,
	fetchJson,
	isRecord,
	recencyPhrase,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
} from "./provider-kit.ts";

/** The OpenAI model for hosted web search when a call names none (pi-web-access's API-key default). */
export const DEFAULT_OPENAI_SEARCH_MODEL = "gpt-6-luna";
/** The xAI model for hosted web search when a call names none. */
export const DEFAULT_XAI_SEARCH_MODEL = "grok-4.5";
const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const XAI_RESPONSES_URL = "https://api.x.ai/v1/responses";
const RESPONSES_TIMEOUT_MS = 60_000;

/** The instruction text both APIs get: use only the search results, cite sources, and how to weigh recency and domains. */
function searchInstruction(options: SearchOptions, kind: "web" | "x"): string {
	const lines = [
		kind === "x"
			? "Search X and answer using only what the X results say."
			: "Search the web and answer using only what the web results say.",
		"Cite your sources inline.",
		`Today's date is ${new Date().toISOString().slice(0, 10)} (UTC).`,
	];
	if (options.recencyFilter) lines.push(`Prefer sources from ${recencyPhrase(options.recencyFilter)}.`);
	lines.push(`Prefer around ${Math.min(options.numResults, 20)} distinct sources.`);
	const filters = domainFilters(options.domainFilter);
	if (filters.allowed.length > 0) lines.push(`Only use sources from: ${filters.allowed.join(", ")}.`);
	if (filters.blocked.length > 0) lines.push(`Do not use sources from: ${filters.blocked.join(", ")}.`);
	return lines.join(" ");
}

function snippetAround(text: string, start: unknown, end: unknown): string {
	if (typeof start === "number" && typeof end === "number" && start >= 0 && end > start && end <= text.length) {
		return text.slice(start, end).replace(/\s+/g, " ").trim().slice(0, 600);
	}
	return "";
}

function sourceUrl(value: unknown): string {
	if (typeof value === "string") return /^https?:\/\//i.test(value) ? value : "";
	if (!isRecord(value)) return "";
	for (const key of ["url", "source_website_url", "uri"]) {
		if (typeof value[key] === "string" && /^https?:\/\//i.test(value[key])) return value[key];
	}
	return "";
}

function sourceTitle(value: unknown, url: string): string {
	if (isRecord(value)) {
		for (const key of ["title", "caption", "name"]) {
			if (typeof value[key] === "string" && value[key].trim() !== "") return value[key].trim();
		}
	}
	try {
		return new URL(url).hostname;
	} catch {
		return url;
	}
}

/** Reads a Responses API body: the answer text, citation results and search-call sources. */
export function parseResponsesSearch(
	data: Record<string, unknown>,
	numResults: number,
	citations?: unknown,
): { answer: string; results: SearchResult[]; sawSearchCall: boolean } {
	const output = Array.isArray(data.output) ? data.output : [];
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	const addResult = (url: string, title: string, snippet = "") => {
		if (url === "" || seen.has(url)) return;
		seen.add(url);
		results.push({ title: title || url, url, snippet });
	};
	const answerParts: string[] = [];
	let sawSearchCall = false;
	for (const item of output) {
		if (!isRecord(item)) continue;
		if (item.type === "web_search_call" || item.type === "x_search_call") sawSearchCall = true;
		if (item.type !== "message" || !Array.isArray(item.content)) continue;
		for (const part of item.content) {
			if (!isRecord(part)) continue;
			const text = typeof part.text === "string" ? part.text : "";
			if (text.trim() !== "") answerParts.push(text.trim());
			if (!Array.isArray(part.annotations)) continue;
			for (const annotation of part.annotations) {
				if (!isRecord(annotation) || annotation.type !== "url_citation") continue;
				const url = sourceUrl(annotation);
				if (url === "") continue;
				addResult(
					url,
					sourceTitle(annotation, url),
					snippetAround(text, annotation.start_index, annotation.end_index),
				);
			}
		}
	}
	for (const item of output) {
		if (!isRecord(item)) continue;
		if (item.type !== "web_search_call" && item.type !== "x_search_call" && item.type !== "web_search_call_result")
			continue;
		const action = isRecord(item.action) ? item.action : undefined;
		for (const group of [action?.sources, item.sources, item.results, action?.results]) {
			if (!Array.isArray(group)) continue;
			for (const source of group) {
				const url = sourceUrl(source);
				if (url !== "") addResult(url, sourceTitle(source, url));
			}
		}
	}
	if (Array.isArray(citations)) {
		for (const citation of citations) {
			const url = sourceUrl(citation);
			if (url !== "") addResult(url, sourceTitle(citation, url));
		}
	}
	return {
		answer: answerParts.join("\n").trim(),
		results: results.slice(0, Math.min(numResults, 20)),
		sawSearchCall,
	};
}

/** The hosted `web_search` tool definition with the call's domain filters. */
export function responsesWebSearchTool(options: SearchOptions): Record<string, unknown> {
	const filters = domainFilters(options.domainFilter);
	if (filters.allowed.length === 0 && filters.blocked.length === 0) return { type: "web_search" };
	return {
		type: "web_search",
		filters: {
			...(filters.allowed.length > 0 ? { allowed_domains: filters.allowed } : {}),
			...(filters.blocked.length > 0 ? { blocked_domains: filters.blocked } : {}),
		},
	};
}

/** Searches with OpenAI's hosted `web_search` (Responses API) and an OpenAI API key. */
export async function searchOpenAI(
	query: string,
	options: SearchOptions,
	apiKey: string,
	model?: string,
): Promise<SearchResponse> {
	const { data } = await fetchJson(
		OPENAI_RESPONSES_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: model ?? DEFAULT_OPENAI_SEARCH_MODEL,
				input: [
					{
						role: "user",
						content: [{ type: "input_text", text: `${searchInstruction(options, "web")}\n\n${query}` }],
					},
				],
				tools: [responsesWebSearchTool(options)],
				include: ["web_search_call.action.sources"],
			}),
		},
		{ label: "OpenAI", timeoutMs: RESPONSES_TIMEOUT_MS, signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data)) throw new Error("OpenAI returned an unexpected response");
	const { answer, results, sawSearchCall } = parseResponsesSearch(data, options.numResults);
	if (!sawSearchCall && results.length === 0) throw new Error("OpenAI web_search returned no web_search_call");
	if (answer === "" && results.length === 0) throw new Error("OpenAI web_search returned no answer or sources");
	return { ...(answer === "" ? {} : { answer }), results };
}

/** Searches with xAI's hosted `web_search` on the Responses API and an xAI API key. */
export async function searchXai(
	query: string,
	options: SearchOptions,
	apiKey: string,
	model?: string,
): Promise<SearchResponse> {
	const { data } = await fetchJson(
		XAI_RESPONSES_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				model: model ?? DEFAULT_XAI_SEARCH_MODEL,
				input: `${searchInstruction(options, "web")}\n\n${query}`,
				tools: [{ type: "web_search" }],
			}),
		},
		{ label: "xAI", timeoutMs: RESPONSES_TIMEOUT_MS, signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data)) throw new Error("xAI returned an unexpected response");
	const { answer, results } = parseResponsesSearch(data, options.numResults, data.citations);
	if (answer === "" && results.length === 0) throw new Error("xAI web_search returned no answer or sources");
	return { ...(answer === "" ? {} : { answer }), results };
}
