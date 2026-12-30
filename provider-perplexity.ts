// Perplexity's Search API (`api.perplexity.ai/search`), with an API key from Settings. Shaped after pi-web-access
// (`perplexity.ts`, MIT, (c) Nico Bailon).

import { fetchJson, isRecord, type SearchOptions, type SearchResponse, type SearchResult } from "./provider-kit.ts";

const PERPLEXITY_SEARCH_URL = "https://api.perplexity.ai/search";

/** Keeps only domain-shaped entries of a domain filter (Perplexity rejects anything else). */
function validDomains(domainFilter: readonly string[] | undefined): string[] {
	return (domainFilter ?? []).filter((entry) => {
		const domain = entry.startsWith("-") ? entry.slice(1) : entry;
		return /^[a-zA-Z0-9][a-zA-Z0-9-_.]*\.[a-zA-Z]{2,}$/.test(domain);
	});
}

/** Searches Perplexity's search endpoint: ranked pages, no model-written prose. */
export async function searchPerplexity(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const body: Record<string, unknown> = {
		query,
		max_results: options.numResults,
		search_type: "fast",
		search_context_size: "medium",
		...(options.recencyFilter === undefined ? {} : { search_recency_filter: options.recencyFilter }),
	};
	const domains = validDomains(options.domainFilter);
	if (domains.length > 0) body.search_domain_filter = domains;

	const { data } = await fetchJson(
		PERPLEXITY_SEARCH_URL,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
		{ label: "Perplexity", signal: options.signal, secret: apiKey },
	);
	const items = isRecord(data) && Array.isArray(data.results) ? (data.results as unknown[]) : [];
	const results: SearchResult[] = [];
	for (const raw of items) {
		if (!isRecord(raw)) continue;
		const url = typeof raw.url === "string" ? raw.url : "";
		if (!url) continue;
		results.push({
			title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : `Source ${results.length + 1}`,
			url,
			snippet: typeof raw.snippet === "string" ? raw.snippet.replace(/\s+/g, " ").trim() : "",
		});
		if (results.length >= options.numResults) break;
	}
	return { results };
}
