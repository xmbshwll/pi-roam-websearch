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
	"openai",
	"openai-codex",
	"kimi-coding",
	"gemini",
	"xai",
	"mistral",
	"deepseek",
	"ollama",
	"kagi",
	"bocha",
	"valyu",
	"you",
	"linkup",
	"parallel",
	"anysearch",
	"keenable",
	"ceramic",
	"tinyfish",
	"searchinfinity",
	"querit",
	"parallel-mcp",
	"degoog",
	"ninerouter",
	"cloudflare",
	"tabstack",
	"zai",
	"baizhi",
	"gemini-web",
] as const;

/** A provider's id (see `PROVIDER_IDS`). */
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** The providers whose API key can be saved in Settings. */
export const KEYED_PROVIDERS = [
	"exa",
	"brave",
	"tavily",
	"perplexity",
	"jina",
	"firecrawl",
	"openai",
	"gemini",
	"xai",
	"mistral",
	"deepseek",
	"ollama",
	"kagi",
	"bocha",
	"valyu",
	"you",
	"linkup",
	"parallel",
	"anysearch",
	"keenable",
	"ceramic",
	"tinyfish",
	"searchinfinity",
	"querit",
	"degoog",
	"ninerouter",
	"cloudflare",
	"tabstack",
	"zai",
	"baizhi",
] as const;

/** A provider with an API key (see `KEYED_PROVIDERS`). */
export type KeyedProvider = (typeof KEYED_PROVIDERS)[number];

/** Every secret the plugin keeps in Settings: the providers' API keys and the GitHub token for private repositories. */
export const SECRET_NAMES = [...KEYED_PROVIDERS, "github"] as const;

/** A saved secret's name (see `SECRET_NAMES`). */
export type SecretName = (typeof SECRET_NAMES)[number];

/** Providers that work without a key (their key is optional). */
export const KEYLESS_PROVIDERS: ReadonlySet<ProviderId> = new Set([
	"exa",
	"duckduckgo",
	"anysearch",
	"keenable",
	"parallel-mcp",
	"degoog",
]);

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
	openai: "OpenAI",
	"openai-codex": "OpenAI Codex (Pi sign-in)",
	"kimi-coding": "Kimi Code (Pi sign-in)",
	gemini: "Gemini",
	xai: "xAI",
	mistral: "Mistral",
	deepseek: "DeepSeek",
	ollama: "Ollama",
	kagi: "Kagi",
	bocha: "Bocha",
	valyu: "Valyu",
	you: "You.com",
	linkup: "Linkup",
	parallel: "Parallel",
	anysearch: "AnySearch",
	keenable: "Keenable",
	ceramic: "Ceramic",
	tinyfish: "TinyFish",
	searchinfinity: "Searchinfinity",
	querit: "Querit",
	"parallel-mcp": "Parallel MCP",
	degoog: "degoog",
	ninerouter: "9router",
	cloudflare: "Cloudflare Web Search",
	tabstack: "Tabstack",
	zai: "Z.AI",
	baizhi: "Baizhi",
	"gemini-web": "Gemini Web",
};
