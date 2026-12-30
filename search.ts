// The search engine: chooses providers in the configured order and falls back to the next one when a provider fails
// or answers nothing, like pi-web-access's `auto` chain (MIT, (c) Nico Bailon). Providers with a key come where they
// are configured; Exa's free endpoint and DuckDuckGo's HTML page need only an internet connection.

import { searchBrave } from "./provider-brave.ts";
import { searchDuckDuckGo } from "./provider-duckduckgo.ts";
import { searchExa } from "./provider-exa.ts";
import { searchFirecrawl } from "./provider-firecrawl.ts";
import { searchJina } from "./provider-jina.ts";
import {
	errorMessage,
	isAbortError,
	mapLimit,
	type RecencyFilter,
	type SearchResponse,
	type SearchResult,
} from "./provider-kit.ts";
import { type KeyedProvider, PROVIDER_TITLES, type ProviderChoice, type ProviderId } from "./provider-meta.ts";
import { searchPerplexity } from "./provider-perplexity.ts";
import { searchSearxng } from "./provider-searxng.ts";
import { searchTavily } from "./provider-tavily.ts";

export {
	KEYED_PROVIDERS,
	type KeyedProvider,
	PROVIDER_CHOICES,
	PROVIDER_IDS,
	PROVIDER_TITLES,
	type ProviderChoice,
	type ProviderId,
} from "./provider-meta.ts";

/** The keys the search engine uses: resolved secrets, never stored or logged. */
export type SearchKeys = Partial<Record<KeyedProvider, string>>;

/** What one search runs with: the provider choice, the SearXNG base URL and resolved API keys. */
export type SearchConfig = {
	provider: ProviderChoice;
	searxngUrl: string;
	keys: SearchKeys;
};

/** Options one query runs with. */
export type QueryOptions = {
	numResults: number;
	recencyFilter?: RecencyFilter;
	domainFilter?: readonly string[];
	signal?: AbortSignal;
};

/** One query's outcome: where it was answered (when any provider answered), its results, and why it failed. */
export type QueryAnswer = {
	query: string;
	provider?: ProviderId;
	results: SearchResult[];
	answer?: string;
	error?: string;
};

/** Queries one search call runs at once. */
const QUERY_CONCURRENCY = 3;

/** Whether `provider` can run with `config` now, and when not, what to add. */
export function providerReady(
	provider: ProviderId,
	config: SearchConfig,
): { ready: true } | { ready: false; why: string } {
	if (provider === "duckduckgo") return { ready: true };
	if (provider === "exa") return { ready: true };
	if (provider === "searxng") {
		return config.searxngUrl.trim() !== ""
			? { ready: true }
			: { ready: false, why: "SearXNG needs an instance URL: set it in Settings → Web Search" };
	}
	if (config.keys[provider]) return { ready: true };
	const title = PROVIDER_TITLES[provider];
	return { ready: false, why: `${title} needs an API key: add it in Settings → Web Search` };
}

/** The order `auto` tries: a configured SearXNG first, then Exa (key, else its free endpoint), then keyed providers,
 * and DuckDuckGo last as the keyless fallback. */
function autoChain(config: SearchConfig): ProviderId[] {
	const chain: ProviderId[] = [];
	if (config.searxngUrl.trim() !== "") chain.push("searxng");
	chain.push("exa");
	for (const provider of ["brave", "tavily", "perplexity", "jina", "firecrawl"] as const) {
		if (config.keys[provider]) chain.push(provider);
	}
	chain.push("duckduckgo");
	return chain;
}

async function runProvider(
	provider: ProviderId,
	query: string,
	options: QueryOptions,
	config: SearchConfig,
): Promise<SearchResponse> {
	switch (provider) {
		case "exa":
			return searchExa(query, options, config.keys.exa);
		case "brave":
			return searchBrave(query, options, config.keys.brave ?? "");
		case "tavily":
			return searchTavily(query, options, config.keys.tavily ?? "");
		case "searxng":
			return searchSearxng(query, options, config.searxngUrl);
		case "perplexity":
			return searchPerplexity(query, options, config.keys.perplexity ?? "");
		case "jina":
			return searchJina(query, options, config.keys.jina ?? "");
		case "firecrawl":
			return searchFirecrawl(query, options, config.keys.firecrawl ?? "");
		case "duckduckgo":
			return searchDuckDuckGo(query, options);
	}
}

/**
 * Searches one query. A named provider is used alone (its failure is reported, with a hint when it lacks a key); with
 * `auto` (or the configured choice when the call names none) the chain is tried and the first provider with results
 * answers. Provider failures are not thrown: they come back as `error` naming each attempt.
 */
export async function searchQuery(
	query: string,
	options: QueryOptions,
	config: SearchConfig,
	requested?: ProviderChoice,
): Promise<QueryAnswer> {
	const choice = requested ?? config.provider;
	if (choice !== "auto") {
		const availability = providerReady(choice, config);
		if (!availability.ready) {
			return { query, results: [], error: availability.why };
		}
		try {
			const response = await runProvider(choice, query, options, config);
			const results = response.results.slice(0, options.numResults);
			if (results.length === 0) {
				return { query, results, error: `${PROVIDER_TITLES[choice]} returned no results` };
			}
			return {
				query,
				provider: choice,
				results,
				...(response.answer ? { answer: response.answer } : {}),
			};
		} catch (err) {
			return { query, results: [], error: `${PROVIDER_TITLES[choice]}: ${errorMessage(err)}` };
		}
	}

	const attempts: string[] = [];
	for (const provider of autoChain(config)) {
		const availability = providerReady(provider, config);
		if (!availability.ready) {
			attempts.push(`${PROVIDER_TITLES[provider]}: ${availability.why}`);
			continue;
		}
		try {
			const response = await runProvider(provider, query, options, config);
			const results = response.results.slice(0, options.numResults);
			if (results.length > 0) {
				return {
					query,
					provider,
					results,
					...(response.answer ? { answer: response.answer } : {}),
				};
			}
			attempts.push(`${PROVIDER_TITLES[provider]}: no results`);
		} catch (err) {
			if (isAbortError(err, options.signal)) throw err;
			attempts.push(`${PROVIDER_TITLES[provider]}: ${errorMessage(err)}`);
		}
	}
	return {
		query,
		results: [],
		error: `Every search provider failed. To try one by name, pass provider (for example "duckduckgo").\n${attempts.join("\n")}`,
	};
}

/** Searches `queries` (up to three at once), each with the same options; failures come back inside the answer. */
export async function searchQueries(
	queries: readonly string[],
	options: QueryOptions,
	config: SearchConfig,
	requested?: ProviderChoice,
): Promise<QueryAnswer[]> {
	return mapLimit(queries, QUERY_CONCURRENCY, (query) => searchQuery(query, options, config, requested));
}
