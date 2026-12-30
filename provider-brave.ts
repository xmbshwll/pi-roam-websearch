// Brave Search API (`api.search.brave.com/res/v1/web/search`), with an API key from Settings. Shaped after
// pi-web-access (`brave.ts`, MIT, (c) Nico Bailon): site terms in the query, freshness for recency, results filtered
// again on our side since Brave's `site:` handling is fuzzy.

import {
	domainFilters,
	fetchJson,
	isRecord,
	matchesDomainFilters,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	stripHtml,
	withSiteTerms,
} from "./provider-kit.ts";

const BRAVE_API_BASE_URL = "https://api.search.brave.com/res/v1";

/** Brave's freshness codes for the four recency filters. */
const FRESHNESS: Record<string, string> = { day: "pd", week: "pw", month: "pm", year: "py" };

/** Searches Brave's web index. Throws when the API refuses; the message never contains the key. */
export async function searchBrave(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const searchQuery = withSiteTerms(query, filters);
	const params = new URLSearchParams({
		q: searchQuery,
		// Ask for more than we show when domain filters drop results on our side.
		count: String(filters.allowed.length > 0 || filters.blocked.length > 0 ? 20 : options.numResults),
	});
	if (options.recencyFilter && FRESHNESS[options.recencyFilter]) {
		params.set("freshness", FRESHNESS[options.recencyFilter]!);
	}
	const { data } = await fetchJson(
		`${BRAVE_API_BASE_URL}/web/search?${params.toString()}`,
		{
			method: "GET",
			headers: {
				"X-Subscription-Token": apiKey,
				Accept: "application/json",
				"Accept-Encoding": "gzip",
			},
		},
		{ label: "Brave Search", signal: options.signal, secret: apiKey },
	);
	const items =
		isRecord(data) && isRecord(data.web) && Array.isArray(data.web.results) ? (data.web.results as unknown[]) : [];
	const results: SearchResult[] = [];
	for (const raw of items) {
		if (!isRecord(raw)) continue;
		const url = typeof raw.url === "string" ? raw.url : "";
		if (!url || !matchesDomainFilters(url, filters)) continue;
		results.push({
			title: stripHtml(typeof raw.title === "string" ? raw.title : "") || url,
			url,
			snippet: stripHtml(typeof raw.description === "string" ? raw.description : ""),
		});
		if (results.length >= options.numResults) break;
	}
	return { results };
}
