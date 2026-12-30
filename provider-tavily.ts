// Tavily Search API (`api.tavily.com/search`), with an API key from Settings. Shaped after pi-web-access (`tavily.ts`,
// MIT, (c) Nico Bailon).

import { fetchJson, isRecord, type SearchOptions, type SearchResponse, type SearchResult } from "./provider-kit.ts";

const TAVILY_API_BASE_URL = "https://api.tavily.com";

/** Turns a domain filter into Tavily's include/exclude lists. */
function domainBody(domainFilter: readonly string[] | undefined): Record<string, string[]> {
	const include: string[] = [];
	const exclude: string[] = [];
	for (const raw of domainFilter ?? []) {
		const entry = raw.trim();
		if (!entry) continue;
		if (entry.startsWith("-")) {
			const domain = entry.slice(1).trim();
			if (domain) exclude.push(domain);
		} else {
			include.push(entry);
		}
	}
	return {
		...(include.length > 0 ? { include_domains: include } : {}),
		...(exclude.length > 0 ? { exclude_domains: exclude } : {}),
	};
}

/** Searches Tavily; `include_answer: false` keeps the request retrieval-only (no model-written answer). */
export async function searchTavily(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const body = {
		query,
		search_depth: "basic",
		max_results: options.numResults,
		include_answer: false,
		include_raw_content: false,
		...(options.recencyFilter === undefined ? {} : { time_range: options.recencyFilter }),
		...domainBody(options.domainFilter),
	};
	const { data } = await fetchJson(
		`${TAVILY_API_BASE_URL}/search`,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
		{ label: "Tavily", signal: options.signal, secret: apiKey },
	);
	const items = isRecord(data) && Array.isArray(data.results) ? (data.results as unknown[]) : [];
	const results: SearchResult[] = [];
	for (const raw of items) {
		if (!isRecord(raw)) continue;
		const url = typeof raw.url === "string" ? raw.url : "";
		if (!url) continue;
		results.push({
			title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : url,
			url,
			snippet: typeof raw.content === "string" ? raw.content.replace(/\s+/g, " ").trim() : "",
		});
		if (results.length >= options.numResults) break;
	}
	return { results };
}
