// A self-hosted SearXNG instance (`<base>/search?format=json`), with its base URL from Settings. Private search for
// people who run one; loopback and plain HTTP bases are admitted because the person configured the address. Shaped
// after pi-web-access (`searxng.ts`, MIT, (c) Nico Bailon).

import {
	domainFilters,
	isRecord,
	matchesDomainFilters,
	SEARCH_TIMEOUT_MS,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withSiteTerms,
	withTimeout,
} from "./provider-kit.ts";
import { fetchRemoteUrl } from "./ssrf.ts";

/** A usable SearXNG base URL: `http(s)://host[:port][/prefix]`, without a trailing slash; `null` when invalid. */
export function normalizeSearxngUrl(value: string | undefined): string | null {
	const trimmed = value?.trim() ?? "";
	if (!trimmed) return null;
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (!url.hostname) return null;
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Searches a SearXNG instance in its JSON format. */
export async function searchSearxng(query: string, options: SearchOptions, baseUrl: string): Promise<SearchResponse> {
	const normalized = normalizeSearxngUrl(baseUrl);
	if (normalized === null) throw new Error("SearXNG base URL in Settings is not an HTTP(S) address");
	const filters = domainFilters(options.domainFilter);
	const url = new URL(`${normalized}/search`);
	url.searchParams.set("q", withSiteTerms(query, filters));
	url.searchParams.set("format", "json");
	if (options.recencyFilter) url.searchParams.set("time_range", options.recencyFilter);

	let response: Response;
	try {
		response = await fetchRemoteUrl(
			url,
			{
				method: "GET",
				headers: { Accept: "application/json" },
				signal: withTimeout(SEARCH_TIMEOUT_MS, options.signal),
			},
			{
				allowLoopback: true,
				...(options.signal === undefined ? {} : { signal: options.signal }),
			},
		);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`SearXNG request failed: ${message}`);
	}
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw new Error(`SearXNG error ${response.status}: ${text.slice(0, 300)}`);
	}
	let data: unknown;
	try {
		data = await response.json();
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`SearXNG returned invalid JSON: ${message}`);
	}
	const items = isRecord(data) && Array.isArray(data.results) ? (data.results as unknown[]) : [];
	const results: SearchResult[] = [];
	for (const raw of items) {
		if (!isRecord(raw)) continue;
		const urlValue = typeof raw.url === "string" ? raw.url : "";
		if (!urlValue || !matchesDomainFilters(urlValue, filters)) continue;
		results.push({
			title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : urlValue,
			url: urlValue,
			snippet: typeof raw.content === "string" ? raw.content.replace(/\s+/g, " ").trim() : "",
		});
		if (results.length >= options.numResults) break;
	}
	const answers =
		isRecord(data) && Array.isArray(data.answers)
			? data.answers.filter((answer): answer is string => typeof answer === "string" && answer.trim().length > 0)
			: [];
	return {
		results,
		...(answers.length > 0 ? { answer: answers.map((answer) => answer.trim()).join("\n\n") } : {}),
	};
}
