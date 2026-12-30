// DuckDuckGo's keyless HTML search (`html.duckduckgo.com`): the no-account fallback, as in pi-web-access (`duckduckgo.ts`,
// MIT, (c) Nico Bailon). It has no recency or domain parameters, so domains are filtered on the results and recency is
// left to the providers that support it.

import { parseHTML } from "linkedom/worker";
import { netFetch } from "./net.ts";
import {
	BROWSER_USER_AGENT,
	domainFilters,
	matchesDomainFilters,
	SEARCH_TIMEOUT_MS,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withTimeout,
} from "./provider-kit.ts";

const SEARCH_URL = "https://html.duckduckgo.com/html/";

function decodeResultUrl(href: string): string | null {
	try {
		const link = new URL(href, SEARCH_URL);
		const destination = link.searchParams.get("uddg") ?? link.href;
		const url = new URL(destination);
		return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
	} catch {
		return null;
	}
}

/** Searches DuckDuckGo's HTML page and parses its result blocks. */
export async function searchDuckDuckGo(query: string, options: SearchOptions): Promise<SearchResponse> {
	const url = new URL(SEARCH_URL);
	url.searchParams.set("q", query);
	let response: Response;
	try {
		response = await netFetch(url, {
			method: "GET",
			headers: { Accept: "text/html", "User-Agent": BROWSER_USER_AGENT },
			signal: withTimeout(SEARCH_TIMEOUT_MS, options.signal),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new Error(`DuckDuckGo request failed: ${message}`);
	}
	if (!response.ok && response.status !== 202) {
		const body = await response.text().catch(() => "");
		throw new Error(`DuckDuckGo error ${response.status}: ${body.slice(0, 300)}`);
	}
	const html = await response.text();
	const { document } = parseHTML(html);
	const doc = document as unknown as Document;
	if (response.status === 202 || doc.querySelector(".anomaly-modal__box, #challenge-form")) {
		throw new Error(
			"DuckDuckGo answered with a bot check; try again later or add a search provider's API key in Settings → Web Search",
		);
	}
	const filters = domainFilters(options.domainFilter);
	const results: SearchResult[] = [];
	let parseable = 0;
	for (const container of doc.querySelectorAll(".result")) {
		if (container.classList.contains("result--ad")) continue;
		const anchor = container.querySelector(".result__a");
		const title = anchor?.textContent?.trim() ?? "";
		const href = anchor?.getAttribute("href")?.trim() ?? "";
		const resultUrl = href ? decodeResultUrl(href) : null;
		if (!title || !resultUrl) continue;
		parseable++;
		if (!matchesDomainFilters(resultUrl, filters)) continue;
		const snippet = container.querySelector(".result__snippet")?.textContent?.trim() ?? "";
		results.push({ title, url: resultUrl, snippet: snippet.replace(/\s+/g, " ") });
		if (results.length >= options.numResults) break;
	}
	if (parseable === 0 && !doc.querySelector(".no-results__message")) {
		throw new Error("DuckDuckGo returned no parseable results");
	}
	return { results };
}
