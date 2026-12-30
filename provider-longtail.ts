// The long-tail providers: Parallel MCP (keyless or Parallel key), degoog (metasearch, public instance or a
// self-hosted base URL), 9router (self-hosted router), Cloudflare Web Search (account id + API token), Tabstack
// Research (cited report), and Z.AI and Baizhi through their MCP servers. Their request shapes follow pi-web-access's
// provider modules (MIT, (c) Nico Bailon).

import { mcpCallTool, mcpResultText } from "./mcp-http.ts";
import { netConfig, netFetch } from "./net.ts";
import {
	domainFilters,
	errorMessage,
	fetchJson,
	isRecord,
	matchesDomainFilters,
	type RecencyFilter,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withSiteTerms,
	withTimeout,
} from "./provider-kit.ts";
import { fetchRemoteUrl } from "./ssrf.ts";

function clip(value: unknown, max = 600): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function httpUrl(value: unknown): string {
	return typeof value === "string" && /^https?:\/\//i.test(value.trim()) ? value.trim() : "";
}

/** Maps raw entries to results, filtering domains and slicing to `numResults`. */
function mapResults(
	entries: readonly unknown[],
	options: SearchOptions,
	pick: (entry: Record<string, unknown>) => { title?: unknown; url?: unknown; snippet?: unknown },
): SearchResult[] {
	const filters = domainFilters(options.domainFilter);
	const out: SearchResult[] = [];
	const seen = new Set<string>();
	for (const raw of entries) {
		if (!isRecord(raw)) continue;
		const item = pick(raw);
		const url = httpUrl(item.url);
		if (url === "" || seen.has(url) || !matchesDomainFilters(url, filters)) continue;
		seen.add(url);
		out.push({ title: clip(item.title, 300) || url, url, snippet: clip(item.snippet, 800) });
		if (out.length >= options.numResults) break;
	}
	return out;
}

// --- Parallel MCP (keyless or Parallel key) --------------------------------------------------------------------------

const PARALLEL_MCP_URL = "https://search.parallel.ai/mcp";
const PARALLEL_PROMPT_LABELS: Record<RecencyFilter, string> = {
	day: "past 24 hours",
	week: "past week",
	month: "past month",
	year: "past year",
};

/** Parallel's MCP web search (`search.parallel.ai/mcp`); an API key raises its rate limits. */
export async function searchParallelMcp(
	query: string,
	options: SearchOptions,
	apiKey: string | undefined,
): Promise<SearchResponse> {
	const parts = [query];
	for (const raw of options.domainFilter ?? []) {
		const entry = raw.trim();
		if (entry === "") continue;
		const domain = entry.startsWith("-") ? entry.slice(1).trim() : entry;
		if (domain !== "") parts.push(`${entry.startsWith("-") ? "-site:" : "site:"}${domain}`);
	}
	if (options.recencyFilter) parts.push(PARALLEL_PROMPT_LABELS[options.recencyFilter]);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		"User-Agent": "pi-roam-web-search",
		...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
	};
	const response = await netFetch(PARALLEL_MCP_URL, {
		method: "POST",
		headers,
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "web_search", arguments: { objective: query, search_queries: [parts.join(" ")] } },
		}),
		signal: withTimeout(60_000, options.signal),
	});
	const body = await response.text();
	if (!response.ok) {
		if (response.status === 429)
			throw new Error("Parallel MCP rate limit reached (add a Parallel API key in Settings for higher limits)");
		throw new Error(`Parallel MCP error ${response.status}: ${body.slice(0, 300)}`);
	}
	let parsed:
		| {
				result?: { content?: { type?: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
				error?: { message?: string };
		  }
		| undefined;
	for (const candidateText of [
		...body
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trim()),
		body,
	]) {
		if (candidateText === "") continue;
		try {
			const candidate = JSON.parse(candidateText) as typeof parsed;
			if (
				candidate !== undefined &&
				candidate !== null &&
				(candidate.result !== undefined || candidate.error !== undefined)
			) {
				parsed = candidate;
				break;
			}
		} catch {
			// Try the next candidate text.
		}
	}
	if (parsed === undefined) throw new Error("Parallel MCP returned invalid JSON-RPC content");
	if (parsed.error !== undefined) throw new Error(`Parallel MCP error: ${parsed.error.message ?? "unknown error"}`);
	if (parsed.result?.isError === true) throw new Error("Parallel MCP search returned an error");
	let payload: unknown = parsed.result?.structuredContent;
	if (payload === undefined) {
		const text = parsed.result?.content?.find(
			(item) => item.type === "text" && typeof item.text === "string" && item.text.trim() !== "",
		)?.text;
		if (text === undefined) throw new Error("Parallel MCP returned empty content");
		try {
			payload = JSON.parse(text) as unknown;
		} catch {
			payload = text;
		}
	}
	let entries: unknown[] = [];
	if (typeof payload === "string") {
		// Text form: `Title: ... / URL: ... / Text: ...` blocks.
		for (const block of payload.split(/(?=^Title: )/m)) {
			const url = block.match(/^URL: (.+)/m)?.[1]?.trim();
			if (url === undefined) continue;
			const title = block.match(/^Title: (.+)/m)?.[1]?.trim() ?? "";
			const textStart = block.indexOf("\nText: ");
			const excerpt = textStart >= 0 ? block.slice(textStart + 7) : "";
			entries.push({ url, title, excerpts: excerpt === "" ? [] : [excerpt] });
		}
	} else if (isRecord(payload) && Array.isArray(payload.results)) {
		entries = payload.results;
	}
	const results = mapResults(entries, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: Array.isArray(entry.excerpts) ? entry.excerpts.filter((x) => typeof x === "string").join(" ") : "",
	}));
	return { results };
}

// --- degoog ----------------------------------------------------------------------------------------------------------

/** degoog metasearch (public `https://degoog.org` or a self-hosted base URL); optional API key. */
export async function searchDegoog(
	query: string,
	options: SearchOptions,
	baseUrl: string,
	apiKey: string | undefined,
): Promise<SearchResponse> {
	const base = baseUrl.replace(/\/+$/, "");
	const filters = domainFilters(options.domainFilter);
	const body: Record<string, unknown> = { query: withSiteTerms(query, filters), type: "web", page: 1 };
	if (options.recencyFilter) body.time = options.recencyFilter;
	const { allowRanges } = netConfig();
	const response = await fetchRemoteUrl(
		`${base}/api/search`,
		{
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
			},
			body: JSON.stringify(body),
		},
		{
			allowLoopback: true,
			...(allowRanges.length > 0 ? { allowRanges } : {}),
			...(options.signal === undefined ? {} : { signal: options.signal }),
		},
	);
	const text = await response.text();
	if (!response.ok) throw new Error(`degoog error ${response.status}: ${text.slice(0, 300)}`);
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (err) {
		throw new Error(`degoog returned invalid JSON: ${errorMessage(err)}`);
	}
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("degoog returned an unexpected response");
	const results = mapResults(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.snippet ?? entry.content,
	}));
	return { results };
}

// --- 9router ---------------------------------------------------------------------------------------------------------

/** 9router, a self-hosted router whose `/search` proxies a search provider; key optional. */
export async function searchNineRouter(
	query: string,
	options: SearchOptions,
	baseUrl: string,
	apiKey: string | undefined,
): Promise<SearchResponse> {
	const base = baseUrl.replace(/\/+$/, "");
	const filters = domainFilters(options.domainFilter);
	const body: Record<string, unknown> = {
		provider: "serper",
		query,
		max_results: options.numResults,
		...(options.recencyFilter ? { time_range: options.recencyFilter } : {}),
		...(filters.allowed.length > 0 ? { domain_filter: filters.allowed } : {}),
	};
	const { data } = await fetchJson(
		`${base}/search`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json",
				...(apiKey === undefined ? {} : { Authorization: `Bearer ${apiKey}` }),
			},
			body: JSON.stringify(body),
		},
		{ label: "9router", signal: options.signal, ...(apiKey === undefined ? {} : { secret: apiKey }) },
	);
	if (!isRecord(data) || !Array.isArray(data.results)) throw new Error("9router returned an unexpected response");
	const results = mapResults(data.results, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.snippet,
	}));
	const answer = typeof data.answer === "string" && data.answer.trim() !== "" ? data.answer.trim() : undefined;
	return { results, ...(answer === undefined ? {} : { answer }) };
}

// --- Cloudflare Web Search -------------------------------------------------------------------------------------------

const CLOUDFLARE_PROVIDER_FILTERS: Record<string, string> = {
	ceramic: "Ceramic",
	exa: "Exa",
	linkup: "Linkup",
};

/** Cloudflare Web Search (`/accounts/<id>/ai/websearch/`), through an AI Gateway with an API token. */
export async function searchCloudflare(
	query: string,
	options: SearchOptions,
	apiKey: string,
	accountId: string,
	gatewayId: string,
): Promise<SearchResponse> {
	if (accountId.trim() === "")
		throw new Error("Cloudflare Web Search needs the account ID: set it in Settings → Web Search");
	const filters = domainFilters(options.domainFilter);
	const hasFilters = filters.allowed.length > 0 || filters.blocked.length > 0;
	const body = {
		query: withSiteTerms(query, filters),
		provider: "ceramic",
		limit: hasFilters ? 10 : Math.min(10, options.numResults),
		options: { gateway: { id: gatewayId.trim() === "" ? "default" : gatewayId.trim() } },
	};
	const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId.trim())}/ai/websearch/`;
	const { data } = await fetchJson(
		url,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
			body: JSON.stringify(body),
		},
		{ label: "Cloudflare Web Search", timeoutMs: 30_000, signal: options.signal, secret: apiKey },
	);
	const envelope = isRecord(data) && isRecord(data.result) && !Array.isArray(data.items) ? data.result : data;
	if (!isRecord(envelope) || !Array.isArray(envelope.items))
		throw new Error("Cloudflare Web Search returned an unexpected response");
	const results = mapResults(envelope.items, options, (entry) => ({
		title: entry.title,
		url: entry.url,
		snippet: entry.description,
	}));
	return { results };
}

/** Kept for readers of the provider table: the providers Cloudflare can route to. */
export const CLOUDFLARE_PROVIDERS = Object.keys(CLOUDFLARE_PROVIDER_FILTERS);

// --- Tabstack Research -----------------------------------------------------------------------------------------------

const TABSTACK_RESEARCH_URL = "https://api.tabstack.ai/v1/research";

/** Tabstack Research: streams events until a cited report is complete; the report is `answer`, cited pages `results`. */
export async function searchTabstack(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const response = await netFetch(TABSTACK_RESEARCH_URL, {
		method: "POST",
		headers: { Authorization: `Bearer ${apiKey}`, Accept: "text/event-stream", "Content-Type": "application/json" },
		body: JSON.stringify({ query, mode: "fast" }),
		signal: withTimeout(120_000, options.signal),
	});
	const raw = await response.text();
	if (!response.ok) throw new Error(`Tabstack Research error ${response.status}: ${raw.slice(0, 300)}`);
	const events: Array<{ event: string; data: Record<string, unknown> }> = [];
	for (const block of raw.replace(/\r\n?/g, "\n").split(/\n\n+/)) {
		let event = "message";
		const data: string[] = [];
		for (const line of block.split("\n")) {
			if (line.startsWith("event:")) event = line.slice(6).trim();
			else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
		}
		if (data.length === 0) continue;
		try {
			const parsed = JSON.parse(data.join("\n")) as unknown;
			if (isRecord(parsed)) events.push({ event, data: parsed });
		} catch {
			// A malformed frame is skipped.
		}
	}
	const failure = events.find((item) => item.event === "error");
	if (failure !== undefined) {
		const nested =
			isRecord(failure.data.error) && typeof failure.data.error.message === "string"
				? failure.data.error.message
				: "";
		const message = typeof failure.data.message === "string" ? failure.data.message : "";
		throw new Error(`Tabstack Research error: ${nested || message || "unknown error"}`);
	}
	const complete = events.find((item) => item.event === "complete")?.data;
	if (complete === undefined || typeof complete.report !== "string") {
		throw new Error("Tabstack Research returned an invalid response: no complete event with a report");
	}
	const cited =
		isRecord(complete.metadata) && Array.isArray(complete.metadata.citedPages) ? complete.metadata.citedPages : [];
	const results: SearchResult[] = [];
	const filters = domainFilters(options.domainFilter);
	for (const page of cited) {
		if (!isRecord(page)) continue;
		const url = httpUrl(page.url);
		if (url === "" || !matchesDomainFilters(url, filters)) continue;
		const claims = Array.isArray(page.claims)
			? page.claims.filter((claim): claim is string => typeof claim === "string" && claim.trim() !== "")
			: [];
		results.push({
			title: clip(page.title, 300) || url,
			url,
			snippet: clip(
				typeof page.summary === "string" && page.summary.trim() !== "" ? page.summary : claims.join(" "),
				800,
			),
		});
	}
	return { answer: complete.report.trim(), results: results.slice(0, options.numResults) };
}

// --- Z.AI (GLM Coding Plan MCP) --------------------------------------------------------------------------------------

const ZAI_MCP_URL = "https://api.z.ai/api/mcp/web_search_prime/mcp";
const ZAI_RECENCY: Record<RecencyFilter, string> = {
	day: "oneDay",
	week: "oneWeek",
	month: "oneMonth",
	year: "oneYear",
};

/** Z.AI's `web_search_prime` MCP tool; a single included domain may be passed, exclusions are not supported upstream. */
export async function searchZai(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const domains = (options.domainFilter ?? []).map((raw) => raw.trim()).filter(Boolean);
	if (domains.length > 1 || domains.some((raw) => raw.startsWith("-"))) {
		throw new Error("Z.AI domainFilter supports a single included domain");
	}
	const domain = domains[0]?.toLowerCase();
	const result = await mcpCallTool(ZAI_MCP_URL, {
		apiKey,
		tool: ["web_search_prime", "webSearchPrime"],
		args: {
			search_query: query.trim(),
			...(options.recencyFilter ? { search_recency_filter: ZAI_RECENCY[options.recencyFilter] } : {}),
			...(domain ? { search_domain_filter: domain } : {}),
		},
		client: "pi-roam-web-search-zai",
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
	const text: string = mcpResultText(result);
	let value: unknown = text;
	try {
		value = JSON.parse(text);
		if (typeof value === "string") value = JSON.parse(value);
	} catch {
		throw new Error("Z.AI returned invalid response: expected a result list");
	}
	if (!Array.isArray(value)) throw new Error("Z.AI returned invalid response: expected a result list");
	const filtered =
		domain === undefined
			? value
			: value.filter((entry) => {
					if (!isRecord(entry) || typeof entry.link !== "string") return false;
					try {
						const host = new URL(entry.link).hostname.toLowerCase();
						return host === domain || host.endsWith(`.${domain}`);
					} catch {
						return false;
					}
				});
	const results = mapResults(filtered, options, (entry) => ({
		title: entry.title,
		url: entry.link,
		snippet: entry.content,
	}));
	return { results };
}

// --- Baizhi (MCP) ----------------------------------------------------------------------------------------------------

const BAIZHI_MCP_URL = "https://agent-toolkit.app.baizhi.cloud/mcp";

/** Baizhi's `websearch_search` MCP tool: its answer is the summary text (no structured result list is documented). */
export async function searchBaizhi(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const domains: string[] = [];
	const excludeDomains: string[] = [];
	for (const raw of options.domainFilter ?? []) {
		const bare = raw.trim().replace(/^-/, "").trim();
		if (bare === "") continue;
		const domain = bare.toLowerCase();
		(raw.trim().startsWith("-") ? excludeDomains : domains).push(domain);
	}
	const result = await mcpCallTool(BAIZHI_MCP_URL, {
		apiKey,
		tool: "websearch_search",
		args: {
			query: query.trim(),
			count: options.numResults,
			need_summary: false,
			time_range: options.recencyFilter ?? "month",
			...(domains.length > 0 || excludeDomains.length > 0
				? {
						filter: {
							...(domains.length > 0 ? { domains } : {}),
							...(excludeDomains.length > 0 ? { exclude_domains: excludeDomains } : {}),
						},
					}
				: {}),
		},
		client: "pi-roam-web-search-baizhi",
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
	const text = mcpResultText(result);
	if (text.trim() === "") throw new Error("Baizhi returned no search text");
	return { answer: text, results: [] };
}
