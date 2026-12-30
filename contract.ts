// The web search tools kind (`xmbshwll.web-search.tools`, the agent tools interface): the agents' search, fetch and
// content tools, one switch each, plus `manage` for the kind's own tools (`make`, `config`, `switch`, `configure`), and
// how searches run: the provider choice, a SearXNG URL, the inline size limit, and the provider API keys (their values
// never leave the server; the kind tells which providers have one). Data only: every facet imports it.

import {
	admin,
	arr,
	bool,
	described,
	editor,
	type IdOf,
	int,
	method,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { webSearchPlugin } from "./plugin.ts";
import { KEYED_PROVIDERS, PROVIDER_CHOICES } from "./provider-meta.ts";

// The plugin's message catalog, for translations (`translations`).
export { messages } from "./messages.ts";

/** The tools the switches give the agents, in the order Settings shows them. */
export const WEB_SEARCH_TOOLS = ["search", "fetch", "content"] as const;

/** A web search tool's name (one of `WEB_SEARCH_TOOLS`). */
export type WebSearchTool = (typeof WEB_SEARCH_TOOLS)[number];

/** A web search tool's name (see `WebSearchTool`). */
export const WebSearchTool = oneOf(...WEB_SEARCH_TOOLS);

/** Every switch the kind knows: each tool's, then `manage` (the agents may use the kind's own tools). */
export const WEB_SEARCH_SWITCHES = [...WEB_SEARCH_TOOLS, MANAGE] as const;

/** A web search tools switch: a tool's (`WebSearchTool`) or `manage`. */
export const WebSearchSwitch = oneOf(...WEB_SEARCH_SWITCHES);

/** A web search tools switch (see `WebSearchSwitch`). */
export type WebSearchSwitch = (typeof WEB_SEARCH_SWITCHES)[number];

/** The switches off (absent: on). */
export const Disabled = arr(WebSearchSwitch);

/** A provider choice: `auto` or one provider's id. */
export const ProviderChoice = oneOf(...PROVIDER_CHOICES);

/** A provider choice (see `ProviderChoice`). */
export type ProviderChoice = (typeof PROVIDER_CHOICES)[number];

/** A provider whose API key can be saved. */
export const KeyedProvider = oneOf(...KEYED_PROVIDERS);

/** A provider whose API key can be saved (see `KeyedProvider`). */
export type KeyedProvider = (typeof KEYED_PROVIDERS)[number];

/** The default search provider choice: the `auto` chain. */
export const DEFAULT_PROVIDER: ProviderChoice = "auto";

/** The default inline content limit: how much page text a tool shows in one answer, in characters. */
export const DEFAULT_MAX_INLINE_CHARS = 30_000;

/** The inline content limit: at least 1,000 characters, at most 200,000. */
export const MaxInlineChars = int({ min: 1_000, max: 200_000 });

/** How recent search results must be. */
export const RecencyFilter = oneOf("day", "week", "month", "year");

/** How recent results must be (see `RecencyFilter`). */
export type RecencyFilter = Static<typeof RecencyFilter>;

/** How a page is read: readable Markdown, or its exact textual body. */
export const FetchMode = oneOf("readable", "raw");

/** How a page is read (see `FetchMode`). */
export type FetchMode = Static<typeof FetchMode>;

/** The non-secret settings of a web search tools thing. */
export const WebSearchValues = obj({
	provider: ProviderChoice,
	searxngUrl: str(),
	maxInlineChars: MaxInlineChars,
});

/** The non-secret settings of a web search tools thing (see `WebSearchValues`). */
export type WebSearchValues = Static<typeof WebSearchValues>;

/** The fields of a change of the settings: each given replaces its own, each left out is kept. */
export const WebSearchChange = obj({
	provider: opt(ProviderChoice),
	searxngUrl: opt(str({ max: 500 })),
	maxInlineChars: opt(MaxInlineChars),
});

/** A change of the settings (see `WebSearchChange`). */
export type WebSearchChange = Static<typeof WebSearchChange>;

/** What a search tool call takes: one or more queries (at most five), and how to run them. */
export const SearchArgs = obj({
	queries: described(
		arr(described(str({ min: 1, max: 500 }), "One search query."), { min: 1, max: 5 }),
		"The queries to search for; each is searched on its own, up to five.",
	),
	provider: opt(
		described(ProviderChoice, "Search with this provider only (or `auto`), instead of the configured one."),
	),
	numResults: opt(described(int({ min: 1, max: 20 }), "Results per query, 5 by default, at most 20.")),
	recencyFilter: opt(described(RecencyFilter, "Only results from the last day, week, month or year.")),
	domainFilter: opt(
		described(
			arr(described(str({ min: 1, max: 200 }), "A domain to include, or `-example.com` to exclude."), { max: 20 }),
			"Limit results to these domains, or exclude them with a leading `-`.",
		),
	),
});

/** What a search tool call takes (see `SearchArgs`). */
export type SearchArgs = Static<typeof SearchArgs>;

/** One search result. */
export const SearchHit = obj({
	title: str(),
	url: str(),
	snippet: str(),
});

/** One search result (see `SearchHit`). */
export type SearchHit = Static<typeof SearchHit>;

/** One query's answer: the provider that answered (when one did), its results, and why it failed. */
export const QueryAnswer = obj({
	query: str(),
	provider: opt(str()),
	answer: opt(str()),
	results: arr(SearchHit),
	error: opt(str()),
});

/** One query's answer (see `QueryAnswer`). */
export type QueryAnswer = Static<typeof QueryAnswer>;

/** What a search tool call answers: one answer per query. */
export const SearchOutcome = obj({ queries: arr(QueryAnswer) });

/** What a search tool call answers (see `SearchOutcome`). */
export type SearchOutcome = Static<typeof SearchOutcome>;

/** What a fetch tool call takes: one or more URLs (at most five) and how to read them. */
export const FetchArgs = obj({
	urls: described(
		arr(described(str({ min: 1, max: 2_000 }), "One http(s) URL."), { min: 1, max: 5 }),
		"The URLs to read, up to five.",
	),
	mode: opt(
		described(FetchMode, "`readable` (the default) returns Markdown; `raw` returns the textual body as it is."),
	),
});

/** What a fetch tool call takes (see `FetchArgs`). */
export type FetchArgs = Static<typeof FetchArgs>;

/** One fetched page: its text, or why it could not be read. */
export const FetchedPage = obj({
	url: str(),
	title: str(),
	content: str(),
	mimeType: opt(str()),
	error: opt(str()),
});

/** One fetched page (see `FetchedPage`). */
export type FetchedPage = Static<typeof FetchedPage>;

/** What a fetch tool call answers: one page per URL. */
export const FetchOutcome = obj({ pages: arr(FetchedPage) });

/** What a fetch tool call answers (see `FetchOutcome`). */
export type FetchOutcome = Static<typeof FetchOutcome>;

/** What a web search tools thing is at its first values. */
export const FIRST_VALUES: WebSearchValues = {
	provider: DEFAULT_PROVIDER,
	searxngUrl: "",
	maxInlineChars: DEFAULT_MAX_INLINE_CHARS,
};

/**
 * The web search tools: which are switched off (state), the provider choice, SearXNG URL and inline size limit
 * (`WebSearchValues`), and which providers have an API key saved (`keyed`; never the keys themselves), changed with
 * Edit; Use gives the agents the tools and the setter methods that run searches for them.
 */
export const WebSearchToolsKind = webSearchPlugin.thing("tools", {
	implements: AgentTools,
	version: 1,
	// Override here: people at Editor make one nearer, agents only at Admin (it changes what agents may do).
	make: { atLeast: { people: editor, agents: admin } },
	override: true,
	state: {
		disabled: Disabled,
		provider: ProviderChoice,
		searxngUrl: str(),
		maxInlineChars: MaxInlineChars,
		keyed: arr(KeyedProvider),
	},
	methods: {
		/** One switch flipped in its value's transaction, the others kept: two at once both hold. Answers `disabled` then. */
		switchTool: method(obj({ tool: WebSearchSwitch, on: bool() }), Disabled),
		/** Changes the settings given, keeping the others, in the value's transaction. Answers the settings then. */
		configure: method(WebSearchChange, WebSearchValues),
		/**
		 * Saves `value` as `provider`'s API key in this Pi's secret vault and answers which providers have a key now.
		 * The value goes to the vault, never into state, a log or an answer.
		 */
		setKey: method(obj({ provider: KeyedProvider, value: str({ min: 1, max: 4_000 }) }), arr(KeyedProvider)),
		/** Removes `provider`'s saved API key and answers which providers have a key now. */
		removeKey: method(obj({ provider: KeyedProvider }), arr(KeyedProvider)),
		/**
		 * Searches the web with the queries given using this thing's settings and saved keys. Runs on the server, so
		 * keys stay in the vault; failures come back in `error` per query.
		 */
		search: method(SearchArgs, SearchOutcome),
		/** Reads the URLs given using this thing's saved keys, on the server. Failures come back in `error` per page. */
		fetch: method(FetchArgs, FetchOutcome),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["disabled", "provider", "searxngUrl", "maxInlineChars", "keyed"],
			atLeast: viewer,
		},
		use: {
			label: messages.message("tickUse"),
			for: "agents",
			gives: ["read", "search", "fetch"],
			atLeast: viewer,
		},
		// An editing tick gives the reading one (target §3).
		edit: {
			label: messages.message("tickEdit"),
			gives: ["read", "switchTool", "configure", "setKey", "removeKey"],
			atLeast: { people: editor, agents: admin },
		},
	},
	input: obj({
		disabled: opt(Disabled),
		provider: opt(ProviderChoice),
		searxngUrl: opt(str({ max: 500 })),
		maxInlineChars: opt(MaxInlineChars),
	}),
	seed: { name: "Web Search", input: {} },
});

/** A web search tools thing's id. */
export type WebSearchToolsId = IdOf<typeof WebSearchToolsKind>;

/** A web search tools thing's id as a schema (see `WebSearchToolsKind`). */
export const WebSearchToolsId = str<WebSearchToolsId>();
