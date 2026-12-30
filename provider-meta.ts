// The search providers' names and titles: data only, so the contract, the settings page and the server's search engine
// may all import it without pulling any provider code into a page or a contract.

/** Every provider the plugin can search with. */
export const PROVIDER_IDS = [
	"exa",
	"brave",
	"tavily",
	"searxng",
	"perplexity",
	"jina",
	"firecrawl",
	"duckduckgo",
] as const;

/** A provider's id (see `PROVIDER_IDS`). */
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** The providers whose API key can be saved in Settings. */
export const KEYED_PROVIDERS = ["exa", "brave", "tavily", "perplexity", "jina", "firecrawl"] as const;

/** A provider with an API key (see `KEYED_PROVIDERS`). */
export type KeyedProvider = (typeof KEYED_PROVIDERS)[number];

/** What the `provider` setting and a tool call may ask for: `auto` (the chain) or one provider. */
export const PROVIDER_CHOICES = ["auto", ...PROVIDER_IDS] as const;

/** A provider choice (see `PROVIDER_CHOICES`). */
export type ProviderChoice = (typeof PROVIDER_CHOICES)[number];

/** A provider's name as people read it. */
export const PROVIDER_TITLES: Record<ProviderId, string> = {
	exa: "Exa",
	brave: "Brave Search",
	tavily: "Tavily",
	searxng: "SearXNG",
	perplexity: "Perplexity",
	jina: "Jina",
	firecrawl: "Firecrawl",
	duckduckgo: "DuckDuckGo",
};
