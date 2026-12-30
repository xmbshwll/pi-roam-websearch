// Jina Search (`s.jina.ai`) with an API key from Settings. Shaped after pi-web-access (`jina-search.ts`, MIT, (c) Nico
// Bailon): the query is a path segment, `count` caps results, `site` narrows domains and the recency filter is part of
// the query text.

import {
	BROWSER_USER_AGENT,
	domainFilters,
	fetchJson,
	isRecord,
	matchesDomainFilters,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
} from "./provider-kit.ts";

const JINA_SEARCH_BASE_URL = "https://s.jina.ai/";

/** Searches Jina with its JSON response mode (no page content, so answers stay small). */
export async function searchJina(query: string, options: SearchOptions, apiKey: string): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const exclusions = filters.blocked.map((domain) => ` -site:${domain}`).join("");
	const recency = options.recencyFilter ? ` published in the past ${options.recencyFilter}` : "";
	const constrained = `${query.trim()}${exclusions}${recency}`.trim();
	const url = new URL(encodeURIComponent(constrained), JINA_SEARCH_BASE_URL);
	url.searchParams.set("count", String(options.numResults));
	for (const domain of filters.allowed) url.searchParams.append("site", domain);

	const { data } = await fetchJson(
		url.toString(),
		{
			method: "GET",
			headers: {
				Accept: "application/json",
				Authorization: `Bearer ${apiKey}`,
				"User-Agent": BROWSER_USER_AGENT,
				"X-Respond-With": "no-content",
				"X-Retain-Images": "none",
			},
		},
		{ label: "Jina Search", signal: options.signal, secret: apiKey },
	);
	let items: unknown[];
	if (Array.isArray(data)) {
		items = data;
	} else if (isRecord(data)) {
		if (typeof data.code === "number" && data.code !== 200) {
			throw new Error(`Jina Search error ${data.code}: response reported failure`);
		}
		if (!Array.isArray(data.data)) throw new Error("Jina Search returned an unexpected response shape");
		items = data.data;
	} else {
		throw new Error("Jina Search returned an unexpected response shape");
	}
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const raw of items) {
		if (!isRecord(raw)) continue;
		const resultUrl = typeof raw.url === "string" ? raw.url.trim() : "";
		if (!resultUrl || seen.has(resultUrl) || !matchesDomainFilters(resultUrl, filters)) continue;
		seen.add(resultUrl);
		const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : resultUrl;
		const snippet = typeof raw.description === "string" ? raw.description.replace(/\s+/g, " ").trim() : "";
		results.push({ title, url: resultUrl, snippet });
		if (results.length >= options.numResults) break;
	}
	return { results };
}
