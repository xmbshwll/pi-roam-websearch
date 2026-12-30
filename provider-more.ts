// Eleven more search providers, each a small REST call with its API key from Settings: Mistral, DeepSeek, Ollama,
// Kagi, Bocha, Valyu, You.com, Linkup, Parallel, AnySearch and Keenable (Keenable also has a keyless public endpoint).
// Their request shapes and mappings follow pi-web-access's provider modules (MIT, (c) Nico Bailon).

import {
	domainFilters,
	fetchJson,
	isRecord,
	matchesDomainFilters,
	type RecencyFilter,
	recencyCutoff,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withSiteTerms,
} from "./provider-kit.ts";

/** Clamps a string's whitespace and length. */
function clip(value: unknown, max = 600): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function firstString(...values: unknown[]): string {
	for (const value of values) {
		if (typeof value === "string" && value.trim() !== "") return value.trim();
	}
	return "";
}

function httpUrl(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

/** Maps record-like API entries to results, keeping only http(s) URLs the domain filters admit. */
function mapEntries(
	entries: readonly unknown[],
	options: SearchOptions,
	pick: (entry: Record<string, unknown>) => { title?: unknown; url?: unknown; snippet?: unknown },
): SearchResult[] {
	const filters = domainFilters(options.domainFilter);
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const raw of entries) {
		if (!isRecord(raw)) continue;
		const item = pick(raw);
		const url = httpUrl(item.url);
		if (url === "" || seen.has(url) || !matchesDomainFilters(url, filters)) continue;
		seen.add(url);
		results.push({ title: clip(item.title, 300) || url, url, snippet: clip(item.snippet, 800) });
		if (results.length >= options.numResults) break;
	}
	return results;
}

// --- Mistral ---------------------------------------------------------------------------------------------------------

const MISTRAL_CONVERSATIONS_URL = "https://api.mistral.ai/v1/conversations";
/** The Mistral model for web search when a call names none. */
export const DEFAULT_MISTRAL_SEARCH_MODEL = "mistral-small-latest";

function mistralPrompt(query: string, options: SearchOptions): string {
	const lines = ["Search the web and answer using only what the search results say. Cite your sources."];
	if (options.recencyFilter)
		lines.push(
			`Prefer sources from the ${options.recencyFilter === "day" ? "past 24 hours" : `past ${options.recencyFilter}`}.`,
		);
	const filters = domainFilters(options.domainFilter);
	if (filters.allowed.length > 0) lines.push(`Only use sources from: ${filters.allowed.join(", ")}.`);
	if (filters.blocked.length > 0) lines.push(`Do not use sources from: ${filters.blocked.join(", ")}.`);
	return `${lines.join(" ")}\n\n${query}`;
}

/** Mistral Conversations API with its built-in `web_search` tool. */
export async function searchMistral(
	query: string,
	options: SearchOptions,
	apiKey: string,
	model?: string,
): Promise<SearchResponse> {
	const { data } = await fetchJson(
		MISTRAL_CONVERSATIONS_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				inputs: [{ role: "user", content: mistralPrompt(query, options) }],
				stream: false,
				model: model ?? DEFAULT_MISTRAL_SEARCH_MODEL,
				tools: [{ type: "web_search" }],
			}),
		},
		{ label: "Mistral API", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data) || !Array.isArray(data.outputs)) throw new Error("Mistral API returned an unexpected response");
	const answerParts: string[] = [];
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	const filters = domainFilters(options.domainFilter);
	for (const output of data.outputs) {
		if (!isRecord(output) || output.type !== "message.output") continue;
		if (typeof output.content === "string") {
			if (output.content.trim() !== "") answerParts.push(output.content.trim());
			continue;
		}
		if (!Array.isArray(output.content)) continue;
		for (const chunk of output.content) {
			if (!isRecord(chunk)) continue;
			if (chunk.type === "text" && typeof chunk.text === "string" && chunk.text.trim() !== "") {
				answerParts.push(chunk.text.trim());
			}
			if (chunk.type !== "tool_reference") continue;
			const url = httpUrl(chunk.url);
			if (url === "" || seen.has(url) || !matchesDomainFilters(url, filters)) continue;
			seen.add(url);
			results.push({ title: clip(chunk.title, 300) || url, url, snippet: clip(chunk.description, 800) });
			if (results.length >= options.numResults) break;
		}
	}
	const answer = answerParts.join("\n").trim();
	if (answer === "" && results.length === 0) throw new Error("Mistral API returned no answer or sources");
	return { ...(answer === "" ? {} : { answer }), results: results.slice(0, options.numResults) };
}

// --- DeepSeek --------------------------------------------------------------------------------------------------------

const DEEPSEEK_SEARCH_URL = "https://api.deepseek.com/v1/tools/search";

/** DeepSeek's web search tool endpoint (`/v1/tools/search`). */
export async function searchDeepSeek(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const { data } = await fetchJson(
		DEEPSEEK_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({ query, count: options.numResults }),
		},
		{ label: "DeepSeek", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("DeepSeek returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: firstString(entry.summary, entry.snippet),
	}));
	return { results };
}

// --- Ollama ----------------------------------------------------------------------------------------------------------

const OLLAMA_SEARCH_URL = "https://ollama.com/api/web_search";

/** Ollama's web search API (`ollama.com/api/web_search`) with an Ollama API key. */
export async function searchOllama(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const { data } = await fetchJson(
		OLLAMA_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({ query, max_results: options.numResults }),
		},
		{ label: "Ollama", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("Ollama returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.content,
	}));
	return { results };
}

// --- Kagi ------------------------------------------------------------------------------------------------------------

const KAGI_SEARCH_URL = "https://kagi.com/api/v1/search";

/** Kagi Search API (`kagi.com/api/v1/search`), with an API key. Results are nested arrays/trees of t={0,1} items. */
export async function searchKagi(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const { data } = await fetchJson(
		KAGI_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({ query, limit: options.numResults }),
		},
		{ label: "Kagi", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data)) throw new Error("Kagi returned an unexpected response");
	if (Array.isArray(data.errors) && data.errors.length > 0) {
		const message = data.errors
			.map((entry) => (isRecord(entry) ? firstString(entry.message, entry.msg, entry.code) : String(entry)))
			.filter(Boolean)
			.join("; ");
		throw new Error(`Kagi: ${message || "search failed"}`);
	}
	const items: unknown[] = [];
	const collect = (value: unknown): void => {
		if (Array.isArray(value)) {
			for (const entry of value) collect(entry);
			return;
		}
		if (isRecord(value)) items.push(value);
	};
	if (isRecord(data.data)) collect(data.data.search);
	if (items.length === 0) collect(data.data);
	const results = mapEntries(items, options, (entry) => ({
		title: firstString(entry.title, entry.name),
		url: firstString(entry.url, entry.href, entry.link),
		snippet: firstString(entry.snippet, entry.description, entry.summary, entry.content, entry.markdown, entry.text),
	}));
	return { results };
}

// --- Bocha -----------------------------------------------------------------------------------------------------------

const BOCHA_SEARCH_URL = "https://api.bochaai.com/v1/web-search";
const BOCHA_FRESHNESS: Record<RecencyFilter, string> = {
	day: "oneDay",
	week: "oneWeek",
	month: "oneMonth",
	year: "oneYear",
};

/** Bocha Web Search API (`api.bochaai.com/v1/web-search`), with an API key. */
export async function searchBocha(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const { data } = await fetchJson(
		BOCHA_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				query,
				count: options.numResults,
				freshness: options.recencyFilter ? BOCHA_FRESHNESS[options.recencyFilter] : "noLimit",
				summary: true,
			}),
		},
		{ label: "Bocha", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data)) throw new Error("Bocha returned an unexpected response");
	if (data.code !== undefined && Number(data.code) !== 200) {
		throw new Error(`Bocha code ${String(data.code)}: ${firstString(data.msg) || "search failed"}`);
	}
	const pages = isRecord(data.data) && isRecord(data.data.webPages) ? data.data.webPages : undefined;
	const items = pages !== undefined && Array.isArray(pages.value) ? pages.value : [];
	const results = mapEntries(items, options, (entry) => ({
		title: firstString(entry.title, entry.name),
		url: firstString(entry.url, entry.link, entry.href),
		snippet: firstString(entry.summary, entry.snippet, entry.description, entry.content),
	}));
	return { results };
}

// --- Valyu -----------------------------------------------------------------------------------------------------------

const VALYU_SEARCH_URL = "https://api.valyu.ai/v1/search";

/** Valyu Search API (`api.valyu.ai/v1/search`), with an API key. */
export async function searchValyu(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const { data } = await fetchJson(
		VALYU_SEARCH_URL,
		{
			method: "POST",
			headers: { "x-api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				query,
				max_num_results: options.numResults,
				...(filters.allowed.length > 0 ? { included_sources: filters.allowed } : {}),
				...(filters.blocked.length > 0 ? { excluded_sources: filters.blocked } : {}),
				...(options.recencyFilter
					? { start_date: new Date(recencyCutoff(options.recencyFilter)).toISOString().slice(0, 10) }
					: {}),
			}),
		},
		{ label: "Valyu", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data)) throw new Error("Valyu returned an unexpected response");
	if (data.success !== true) throw new Error("Valyu reported the search was not successful");
	const items = Array.isArray(data.results) ? data.results : [];
	const results = mapEntries(items, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: firstString(entry.content, entry.description),
	}));
	return { results };
}

// --- You.com ---------------------------------------------------------------------------------------------------------

const YOU_SEARCH_URL = "https://ydc-index.io/v1/search";

/** You.com Search API (`ydc-index.io/v1/search`), with an API key. */
export async function searchYou(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const { data } = await fetchJson(
		YOU_SEARCH_URL,
		{
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/json", "X-API-Key": apiKey },
			body: JSON.stringify({
				query,
				count: options.numResults,
				...(options.recencyFilter ? { freshness: options.recencyFilter } : {}),
				...(filters.allowed.length > 0 ? { include_domains: filters.allowed } : {}),
				...(filters.blocked.length > 0 ? { exclude_domains: filters.blocked } : {}),
			}),
		},
		{ label: "You.com", timeoutMs: 60_000, signal: options.signal, secret: apiKey },
	);
	const web =
		isRecord(data) && isRecord(data.results) && Array.isArray(data.results.web) ? data.results.web : undefined;
	if (web === undefined) throw new Error("You.com returned an unexpected response");
	const results = mapEntries(web, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: firstString(entry.description, Array.isArray(entry.snippets) ? entry.snippets[0] : undefined),
	}));
	return { results };
}

// --- Linkup ----------------------------------------------------------------------------------------------------------

const LINKUP_SEARCH_URL = "https://api.linkup.so/v1/search";

/** Linkup Search API (`api.linkup.so/v1/search`, standard depth), with an API key. */
export async function searchLinkup(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const { data } = await fetchJson(
		LINKUP_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify({
				q: query,
				depth: "standard",
				outputType: "searchResults",
				maxResults: options.numResults,
				...(options.recencyFilter
					? { fromDate: new Date(recencyCutoff(options.recencyFilter)).toISOString().slice(0, 10) }
					: {}),
				...(filters.allowed.length > 0 ? { includeDomains: filters.allowed } : {}),
				...(filters.blocked.length > 0 ? { excludeDomains: filters.blocked } : {}),
			}),
		},
		{ label: "Linkup", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("Linkup returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.name,
		url: entry.url,
		snippet: entry.content,
	}));
	return { results };
}

// --- Parallel --------------------------------------------------------------------------------------------------------

const PARALLEL_SEARCH_URL = "https://api.parallel.ai/v1/search";

/** Parallel Web Search API (`api.parallel.ai/v1/search`), with an API key. */
export async function searchParallel(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const sourcePolicy = {
		...(filters.allowed.length > 0 ? { include_domains: filters.allowed } : {}),
		...(filters.blocked.length > 0 ? { exclude_domains: filters.blocked } : {}),
		...(options.recencyFilter
			? { after_date: new Date(recencyCutoff(options.recencyFilter)).toISOString().slice(0, 10) }
			: {}),
	};
	const { data } = await fetchJson(
		PARALLEL_SEARCH_URL,
		{
			method: "POST",
			headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
			body: JSON.stringify({
				objective: query,
				search_queries: [query],
				advanced_settings: {
					max_results: options.numResults,
					...(Object.keys(sourcePolicy).length > 0 ? { source_policy: sourcePolicy } : {}),
				},
			}),
		},
		{ label: "Parallel", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("Parallel returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: Array.isArray(entry.excerpts) ? entry.excerpts.filter((x) => typeof x === "string").join(" ") : "",
	}));
	return { results };
}

// --- AnySearch -------------------------------------------------------------------------------------------------------

const ANYSEARCH_URL = "https://api.anysearch.com/v1/search";

/** AnySearch API (`api.anysearch.com/v1/search`); its key is optional on the free tier, sent when saved. */
export async function searchAnySearch(
	query: string,
	options: SearchOptions,
	apiKey: string | undefined,
): Promise<SearchResponse> {
	const { data } = await fetchJson(
		ANYSEARCH_URL,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
			},
			body: JSON.stringify({ query, max_results: Math.min(options.numResults, 10) }),
		},
		{ label: "AnySearch", signal: options.signal, ...(apiKey === undefined ? {} : { secret: apiKey }) },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("AnySearch returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.snippet,
	}));
	return { results };
}

// --- Keenable --------------------------------------------------------------------------------------------------------

const KEENABLE_SEARCH_URL = "https://api.keenable.ai/v1/search";
const KEENABLE_PUBLIC_SEARCH_URL = "https://api.keenable.ai/v1/search/public";

/** Keenable's search API; without a key it uses Keenable's public (rate-limited) endpoint. */
export async function searchKeenable(
	query: string,
	options: SearchOptions,
	apiKey: string | undefined,
): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const hasClauses = filters.allowed.length > 1 || filters.blocked.length > 0;
	const { data } = await fetchJson(
		apiKey === undefined ? KEENABLE_PUBLIC_SEARCH_URL : KEENABLE_SEARCH_URL,
		{
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				"X-Keenable-Title": "pi-roam-web-search",
				...(apiKey === undefined ? {} : { "X-API-Key": apiKey }),
			},
			body: JSON.stringify({
				query: withSiteTerms(query, filters),
				max_results: hasClauses ? Math.min(20, options.numResults + 5) : options.numResults,
				snippet_max_length: 500,
				...(filters.allowed.length === 1 ? { site: filters.allowed[0] } : {}),
				...(options.recencyFilter
					? { published_after: new Date(recencyCutoff(options.recencyFilter)).toISOString().slice(0, 10) }
					: {}),
			}),
		},
		{ label: "Keenable", signal: options.signal, ...(apiKey === undefined ? {} : { secret: apiKey }) },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("Keenable returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: firstString(entry.snippet, entry.description),
	}));
	return { results };
}

// --- Ceramic ---------------------------------------------------------------------------------------------------------

const CERAMIC_SEARCH_URL = "https://api.ceramic.ai/search";

/** Ceramic Search API (`api.ceramic.ai/search`), with an API key. Ceramic has no date filter, so recency is not applied. */
export async function searchCeramic(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const hasClauses = filters.allowed.length > 0 || filters.blocked.length > 0;
	const { data } = await fetchJson(
		CERAMIC_SEARCH_URL,
		{
			method: "POST",
			headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
			body: JSON.stringify({
				query: withSiteTerms(query, filters),
				maxResults: hasClauses ? Math.min(20, options.numResults + 5) : options.numResults,
				maxDescriptionLength: 500,
			}),
		},
		{ label: "Ceramic", signal: options.signal, secret: apiKey },
	);
	const result = isRecord(data) && isRecord(data.result) ? data.result : undefined;
	if (result === undefined || !Array.isArray(result.results))
		throw new Error("Ceramic returned an unexpected response");
	const results = mapEntries(result.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.description,
	}));
	return { results };
}

// --- TinyFish --------------------------------------------------------------------------------------------------------

const TINYFISH_SEARCH_URL = "https://api.search.tinyfish.ai";
const TINYFISH_RECENCY_MINUTES: Record<RecencyFilter, number> = {
	day: 1_440,
	week: 10_080,
	month: 43_200,
	year: 525_600,
};

/** TinyFish Search API (`api.search.tinyfish.ai`), a GET with the key in X-API-Key. */
export async function searchTinyFish(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const params = new URLSearchParams({ query });
	if (filters.allowed.length > 0) params.set("include_domains", filters.allowed.join(","));
	if (filters.blocked.length > 0) params.set("exclude_domains", filters.blocked.join(","));
	if (options.recencyFilter) params.set("recency_minutes", String(TINYFISH_RECENCY_MINUTES[options.recencyFilter]));
	const { data } = await fetchJson(
		`${TINYFISH_SEARCH_URL}?${params.toString()}`,
		{ method: "GET", headers: { Accept: "application/json", "X-API-Key": apiKey } },
		{ label: "TinyFish", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("TinyFish returned an unexpected response");
	const results = mapEntries(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.snippet,
	}));
	return { results };
}

// --- Searchinfinity --------------------------------------------------------------------------------------------------

const SEARCHINFINITY_SEARCH_URL = "https://torchlight.byteintlapi.com/search_api/web_search";
const SEARCHINFINITY_RECENCY: Record<RecencyFilter, string> = {
	day: "OneDay",
	week: "OneWeek",
	month: "OneMonth",
	year: "OneYear",
};

/** Searchinfinity (BytePlus) web search: a bearer key and a capitalized JSON body. */
export async function searchSearchinfinity(
	query: string,
	options: SearchOptions,
	apiKey: string,
): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const filter: Record<string, string> = {};
	if (filters.allowed.length > 0) filter.Sites = filters.allowed.slice(0, 5).join("|");
	if (filters.blocked.length > 0) filter.BlockHosts = filters.blocked.slice(0, 5).join("|");
	const { data } = await fetchJson(
		SEARCHINFINITY_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				Query: query,
				Count: options.numResults,
				...(Object.keys(filter).length > 0 ? { Filter: filter } : {}),
				...(options.recencyFilter ? { TimeRange: SEARCHINFINITY_RECENCY[options.recencyFilter] } : {}),
			}),
		},
		{ label: "Searchinfinity", signal: options.signal, secret: apiKey },
	);
	if (!isRecord(data)) throw new Error("Searchinfinity returned an unexpected response");
	if (isRecord(data.ResponseMetadata) && isRecord(data.ResponseMetadata.Error)) {
		const error = data.ResponseMetadata.Error;
		throw new Error(
			`Searchinfinity error ${String(error.Code ?? error.CodeN ?? "unknown")}: ${firstString(error.Message) || "search failed"}`,
		);
	}
	const web = isRecord(data.Result) && Array.isArray(data.Result.WebResults) ? data.Result.WebResults : undefined;
	if (web === undefined) throw new Error("Searchinfinity returned an unexpected response");
	const results = mapEntries(web, options, (entry) => ({
		title: entry.Title,
		url: entry.Url,
		snippet: firstString(entry.Summary, entry.Snippet),
	}));
	return { results };
}

// --- Querit ----------------------------------------------------------------------------------------------------------

const QUERIT_SEARCH_URL = "https://api.querit.ai/v1/search";
const QUERIT_RECENCY: Record<RecencyFilter, string> = { day: "d1", week: "w1", month: "m1", year: "y1" };

/** Querit Search API (`api.querit.ai/v1/search`), with a bearer key and filters under `filters`. */
export async function searchQuerit(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const bodyFilters: Record<string, unknown> = {};
	if (filters.allowed.length > 0 || filters.blocked.length > 0) {
		bodyFilters.sites = {
			...(filters.allowed.length > 0 ? { include: filters.allowed } : {}),
			...(filters.blocked.length > 0 ? { exclude: filters.blocked } : {}),
		};
	}
	if (options.recencyFilter) bodyFilters.timeRange = { date: QUERIT_RECENCY[options.recencyFilter] };
	const { data } = await fetchJson(
		QUERIT_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "Content-Type": "application/json" },
			body: JSON.stringify({
				query,
				count: options.numResults,
				...(Object.keys(bodyFilters).length > 0 ? { filters: bodyFilters } : {}),
			}),
		},
		{ label: "Querit", signal: options.signal, secret: apiKey },
	);
	const items =
		isRecord(data) && isRecord(data.results) && Array.isArray(data.results.result) ? data.results.result : undefined;
	if (items === undefined) throw new Error("Querit returned an unexpected response");
	const results = mapEntries(items, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.snippet,
	}));
	return { results };
}
