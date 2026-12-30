// The search engine: chooses providers in the configured order and falls back to the next one when a provider fails
// or answers nothing, like pi-web-access's `auto` chain (MIT, (c) Nico Bailon). Providers with a key come where they
// are configured; Exa's free endpoint, DuckDuckGo's HTML page, AnySearch's and Keenable's public endpoints need no
// key. Model-backed providers (OpenAI, Gemini, xAI, Mistral) may take a `model` override per call.

import { type CustomSearchConfig, searchCustom } from "./custom-search.ts";
import { searchGeminiWeb } from "./gemini-web.ts";
import { searchBrave } from "./provider-brave.ts";
import { searchDuckDuckGo } from "./provider-duckduckgo.ts";
import { searchExa } from "./provider-exa.ts";
import { searchFirecrawl } from "./provider-firecrawl.ts";
import { searchGemini } from "./provider-gemini.ts";
import { searchJina } from "./provider-jina.ts";
import {
	errorMessage,
	isAbortError,
	mapLimit,
	type RecencyFilter,
	type SearchResponse,
	type SearchResult,
} from "./provider-kit.ts";
import {
	searchBaizhi,
	searchCloudflare,
	searchDegoog,
	searchNineRouter,
	searchParallelMcp,
	searchTabstack,
	searchZai,
} from "./provider-longtail.ts";
import {
	KEYLESS_PROVIDERS,
	type KeyedProvider,
	PROVIDER_IDS,
	PROVIDER_TITLES,
	type ProviderChoice,
	type ProviderId,
} from "./provider-meta.ts";
import {
	searchAnySearch,
	searchBocha,
	searchCeramic,
	searchDeepSeek,
	searchKagi,
	searchKeenable,
	searchLinkup,
	searchMistral,
	searchOllama,
	searchParallel,
	searchQuerit,
	searchSearchinfinity,
	searchTinyFish,
	searchValyu,
	searchYou,
} from "./provider-more.ts";
import { searchOpenAI, searchXai } from "./provider-openai.ts";
import { searchPerplexity } from "./provider-perplexity.ts";
import { type PiSearchCredential, searchKimiCoding, searchOpenAICodex } from "./provider-pi.ts";
import { searchSearxng } from "./provider-searxng.ts";
import { searchTavily } from "./provider-tavily.ts";

export {
	KEYED_PROVIDERS,
	KEYLESS_PROVIDERS,
	type KeyedProvider,
	PROVIDER_CHOICES,
	PROVIDER_IDS,
	PROVIDER_TITLES,
	type ProviderChoice,
	type ProviderId,
	SECRET_NAMES,
	type SecretName,
} from "./provider-meta.ts";

/** The keys the search engine uses: resolved secrets, never stored or logged. */
export type SearchKeys = Partial<Record<KeyedProvider, string>>;

/** What one search runs with: the provider choice, the SearXNG base URL and resolved API keys. */
export type SearchConfig = {
	provider: ProviderChoice;
	searxngUrl: string;
	keys: SearchKeys;
	/** Whether Google ADC credentials exist, so Gemini can run without an API key. */
	geminiAdc?: boolean;
	/** Whether a Cloudflare AI Gateway token can authenticate Gemini calls. */
	geminiGateway?: boolean;
	/** Base URL of the degoog instance; blank means the public https://degoog.org. */
	degoogUrl?: string;
	/** Base URL of a 9router instance (example: https://your-router/v1); empty: not configured. */
	ninerouterUrl?: string;
	/** Cloudflare account id for Cloudflare Web Search; empty: not configured. */
	cloudflareAccountId?: string;
	/** Browser-cookie preference for Gemini Web: "", "on", "<browser>" or "<browser>:<profile>". */
	browserCookies?: string;
	/** Custom search providers from Settings, by name. */
	custom?: Readonly<Record<string, CustomSearchConfig>>;
	/** The Pi model provider types signed in and available to this session ("openai-codex", "kimi-coding"). */
	piProviders?: readonly string[];
	/** One request's credential from a Pi model provider sign-in (server facet only; absent in the MCP server). */
	piAuth?: (providerType: "openai-codex" | "kimi-coding", model?: string) => Promise<PiSearchCredential | undefined>;
};

/** Options one query runs with. */
export type QueryOptions = {
	numResults: number;
	recencyFilter?: RecencyFilter;
	domainFilter?: readonly string[];
	/** A model id for this call only: OpenAI, xAI, Mistral (and Gemini's search model). */
	model?: string;
	signal?: AbortSignal;
};

/** One query's outcome: where it was answered (when any provider answered), its results, and why it failed. */
export type QueryAnswer = {
	query: string;
	provider?: string;
	results: SearchResult[];
	answer?: string;
	error?: string;
};

/** Queries one search call runs at once. */
const QUERY_CONCURRENCY = 3;

/** Whether `value` is a built-in provider id. */
export function isProviderId(value: string): value is ProviderId {
	return (PROVIDER_IDS as readonly string[]).includes(value);
}

function customProvider(config: SearchConfig, name: string): CustomSearchConfig | undefined {
	if (config.custom === undefined || !Object.hasOwn(config.custom, name)) return undefined;
	return config.custom[name];
}

type ProviderReadiness = { readonly ready: true } | { readonly ready: false; readonly why: string };

const READY: ProviderReadiness = { ready: true };

function notReady(why: string): ProviderReadiness {
	return { ready: false, why };
}

/** Whether `provider` can run with `config` now, and when not, what to add. */
export function providerReady(provider: string, config: SearchConfig): ProviderReadiness {
	if (customProvider(config, provider) !== undefined) return READY;
	if (!isProviderId(provider)) {
		const customs = Object.keys(config.custom ?? {});
		return notReady(
			`Unknown provider "${provider}". Known: ${PROVIDER_IDS.join(", ")}${customs.length > 0 ? `, or a custom provider: ${customs.join(", ")}` : ""}`,
		);
	}
	if (provider === "duckduckgo" || provider === "exa") return READY;
	if (provider === "searxng") {
		return config.searxngUrl.trim() !== ""
			? READY
			: notReady("SearXNG needs an instance URL: set it in Settings → Web Search");
	}
	if (provider === "gemini-web") {
		return (config.browserCookies ?? "").trim() !== ""
			? READY
			: notReady(
					"Gemini Web needs browser cookies: set Browser cookies in Settings → Web Search (on, chrome, brave, …)",
				);
	}
	if (provider === "ninerouter") {
		return (config.ninerouterUrl ?? "").trim() !== ""
			? READY
			: notReady("9router needs its base URL: set it in Settings → Web Search");
	}
	if (provider === "cloudflare") {
		if (config.keys.cloudflare === undefined) {
			return notReady("Cloudflare Web Search needs an API token: add it in Settings → Web Search");
		}
		return (config.cloudflareAccountId ?? "").trim() !== ""
			? READY
			: notReady("Cloudflare Web Search needs its account ID: set it in Settings → Web Search");
	}
	if (provider === "openai-codex" || provider === "kimi-coding") {
		return config.piProviders?.includes(provider) === true
			? READY
			: notReady(
					`${PROVIDER_TITLES[provider]} needs a Pi sign-in: sign in under Settings → Models (or run \`pi auth login ${provider}\` for the MCP server)`,
				);
	}
	if (KEYLESS_PROVIDERS.has(provider)) return READY;
	if (provider === "gemini" && (config.geminiAdc === true || config.geminiGateway === true)) return READY;
	if ((config.keys as Partial<Record<string, string>>)[provider]) return READY;
	return notReady(`${PROVIDER_TITLES[provider]} needs an API key: add it in Settings → Web Search`);
}

/** The order `auto` tries: a configured SearXNG first, then Exa (key, else its free endpoint), then the keyed
 * providers that take part in `auto`, and DuckDuckGo last as the keyless fallback. The other keyed providers are
 * explicit-only (name one as `provider`, or pick it in Settings). */
function autoChain(config: SearchConfig): ProviderId[] {
	const chain: ProviderId[] = [];
	if (config.searxngUrl.trim() !== "") chain.push("searxng");
	chain.push("exa");
	for (const provider of ["openai", "brave", "tavily", "perplexity", "gemini", "jina", "firecrawl"] as const) {
		if (
			config.keys[provider] ||
			(provider === "gemini" && (config.geminiAdc === true || config.geminiGateway === true))
		) {
			chain.push(provider);
		}
	}
	for (const provider of ["openai-codex", "kimi-coding"] as const) {
		if (config.piProviders?.includes(provider) === true) chain.push(provider);
	}
	chain.push("duckduckgo");
	return chain;
}

function answered(query: string, provider: string, response: SearchResponse, numResults: number): QueryAnswer {
	return {
		query,
		provider,
		results: response.results.slice(0, numResults),
		...(response.answer ? { answer: response.answer } : {}),
	};
}

function hasAnswer(response: SearchResponse): boolean {
	return response.results.length > 0 || (response.answer !== undefined && response.answer.trim() !== "");
}

async function runProvider(
	provider: ProviderId,
	query: string,
	options: QueryOptions,
	config: SearchConfig,
): Promise<SearchResponse> {
	const degoogUrl = (config.degoogUrl ?? "").trim() || "https://degoog.org";
	const ninerouterUrl = (config.ninerouterUrl ?? "").trim();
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
		case "openai":
			return searchOpenAI(query, options, config.keys.openai ?? "", options.model);
		case "gemini":
			return searchGemini(query, options, config.keys.gemini, options.model);
		case "xai":
			return searchXai(query, options, config.keys.xai ?? "", options.model);
		case "mistral":
			return searchMistral(query, options, config.keys.mistral ?? "", options.model);
		case "deepseek":
			return searchDeepSeek(query, options, config.keys.deepseek ?? "");
		case "ollama":
			return searchOllama(query, options, config.keys.ollama ?? "");
		case "kagi":
			return searchKagi(query, options, config.keys.kagi ?? "");
		case "bocha":
			return searchBocha(query, options, config.keys.bocha ?? "");
		case "valyu":
			return searchValyu(query, options, config.keys.valyu ?? "");
		case "you":
			return searchYou(query, options, config.keys.you ?? "");
		case "linkup":
			return searchLinkup(query, options, config.keys.linkup ?? "");
		case "parallel":
			return searchParallel(query, options, config.keys.parallel ?? "");
		case "anysearch":
			return searchAnySearch(query, options, config.keys.anysearch);
		case "keenable":
			return searchKeenable(query, options, config.keys.keenable);
		case "ceramic":
			return searchCeramic(query, options, config.keys.ceramic ?? "");
		case "tinyfish":
			return searchTinyFish(query, options, config.keys.tinyfish ?? "");
		case "searchinfinity":
			return searchSearchinfinity(query, options, config.keys.searchinfinity ?? "");
		case "querit":
			return searchQuerit(query, options, config.keys.querit ?? "");
		case "parallel-mcp":
			return searchParallelMcp(query, options, config.keys.parallel);
		case "degoog":
			return searchDegoog(query, options, degoogUrl, config.keys.degoog);
		case "ninerouter":
			return searchNineRouter(query, options, ninerouterUrl, config.keys.ninerouter);
		case "cloudflare":
			return searchCloudflare(
				query,
				options,
				config.keys.cloudflare ?? "",
				config.cloudflareAccountId ?? "",
				"default",
			);
		case "tabstack":
			return searchTabstack(query, options, config.keys.tabstack ?? "");
		case "zai":
			return searchZai(query, options, config.keys.zai ?? "");
		case "baizhi":
			return searchBaizhi(query, options, config.keys.baizhi ?? "");
		case "gemini-web":
			return searchGeminiWeb(query, options, config.browserCookies ?? "");
		case "openai-codex": {
			const credential = await config.piAuth?.("openai-codex", options.model);
			if (credential === undefined) {
				throw new Error(
					"no Pi OpenAI Codex sign-in is available: sign in under Settings → Models (or run `pi auth login openai-codex` for the MCP server)",
				);
			}
			return searchOpenAICodex(query, options, credential, options.model);
		}
		case "kimi-coding": {
			const credential = await config.piAuth?.("kimi-coding", options.model);
			if (credential === undefined) {
				throw new Error(
					"no Pi Kimi Code sign-in is available: sign in under Settings → Models (or run `pi auth login kimi-coding` for the MCP server)",
				);
			}
			return searchKimiCoding(query, options, credential);
		}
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
	requested?: string,
): Promise<QueryAnswer> {
	const choice = requested ?? config.provider;
	if (choice !== "auto") {
		const availability = providerReady(choice, config);
		if (!availability.ready) {
			return { query, results: [], error: availability.why };
		}
		const custom = customProvider(config, choice);
		const title = custom !== undefined ? choice : isProviderId(choice) ? PROVIDER_TITLES[choice] : choice;
		try {
			const response =
				custom !== undefined
					? await searchCustom(choice, custom, query, options)
					: await runProvider(choice as ProviderId, query, options, config);
			if (!hasAnswer(response)) {
				return {
					query,
					results: response.results.slice(0, options.numResults),
					error: `${title} returned no results`,
				};
			}
			return answered(query, choice, response, options.numResults);
		} catch (err) {
			return { query, results: [], error: `${title}: ${errorMessage(err)}` };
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
			if (hasAnswer(response)) return answered(query, provider, response, options.numResults);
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
	requested?: string,
): Promise<QueryAnswer[]> {
	return mapLimit(queries, QUERY_CONCURRENCY, (query) => searchQuery(query, options, config, requested));
}
