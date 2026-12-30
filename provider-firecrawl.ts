// Firecrawl Search (`api.firecrawl.dev/v2/search`), with an API key from Settings. Shaped after pi-web-access
// (`firecrawl.ts`, MIT, (c) Nico Bailon): web results only, domains and recency mapped to Firecrawl's parameters and
// filtered again on our side.

import {
	domainFilters,
	fetchJson,
	isRecord,
	matchesDomainFilters,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
} from "./provider-kit.ts";

const FIRECRAWL_SEARCH_URL = "https://api.firecrawl.dev/v2/search";

const RECENCY_TBS: Record<string, string> = { day: "qdr:d", week: "qdr:w", month: "qdr:m", year: "qdr:y" };

function firstString(...values: unknown[]): string {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return "";
}

/** Searches Firecrawl's web index; full-page scraping is not requested, so answers stay small. */
export async function searchFirecrawl(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const tbs = options.recencyFilter ? RECENCY_TBS[options.recencyFilter] : undefined;
	const body = {
		query,
		limit: options.numResults,
		sources: ["web"],
		...(filters.allowed.length > 0 ? { includeDomains: filters.allowed } : {}),
		...(filters.allowed.length === 0 && filters.blocked.length > 0 ? { excludeDomains: filters.blocked } : {}),
		...(tbs === undefined ? {} : { tbs }),
	};
	const { data } = await fetchJson(
		FIRECRAWL_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
		{ label: "Firecrawl", signal: options.signal, secret: apiKey },
	);
	if (isRecord(data) && data.success === false) {
		const reason = typeof data.error === "string" && data.error.trim() ? data.error.trim() : "unknown error";
		throw new Error(`Firecrawl search failed: ${reason}`);
	}
	const envelope = isRecord(data) && isRecord(data.data) ? data.data : undefined;
	const web = isRecord(envelope) && Array.isArray(envelope.web) ? envelope.web : [];
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const raw of web) {
		if (!isRecord(raw)) continue;
		const metadata = isRecord(raw.metadata) ? raw.metadata : {};
		const url = firstString(raw.url, metadata.sourceURL, metadata.url);
		if (!url || seen.has(url) || !matchesDomainFilters(url, filters)) continue;
		seen.add(url);
		results.push({
			title: firstString(raw.title, metadata.title) || url,
			url,
			snippet: firstString(raw.description, raw.snippet, metadata.description).replace(/\s+/g, " "),
		});
		if (results.length >= options.numResults) break;
	}
	return { results };
}
