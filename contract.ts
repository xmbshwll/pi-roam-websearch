// The web search tools kind (`xmbshwll.web-search.tools`, the agent tools interface): the agents' search, fetch,
// content and source_check tools, one switch each, plus `manage` for the kind's own tools (`make`, `config`, `switch`,
// `configure`), and how searches run: the provider choice, a SearXNG URL, the inline size limit, and the API keys and
// GitHub token (their values never leave the server; the kind tells which secrets exist). Data only: every facet
// imports it.

import {
	admin,
	arr,
	bool,
	described,
	editor,
	type IdOf,
	int,
	lit,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { AgentTools, MANAGE } from "@earendil-works/pi-roam/v1/harness";
import { messages } from "./messages.ts";
import { webSearchPlugin } from "./plugin.ts";
import { PROVIDER_CHOICES, SECRET_NAMES } from "./provider-meta.ts";

// The plugin's message catalog, for translations (`translations`).
export { messages } from "./messages.ts";

/** The tools the switches give the agents, in the order Settings shows them. */
export const WEB_SEARCH_TOOLS = ["search", "fetch", "content", "source_check"] as const;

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

/** A secret that can be saved in Settings: a provider's API key or the GitHub token. */
export const KeyedProvider = oneOf(...SECRET_NAMES);

/** A secret that can be saved in Settings (see `KeyedProvider`). */
export type KeyedProvider = (typeof SECRET_NAMES)[number];

/** The default search provider choice: the `auto` chain. */
export const DEFAULT_PROVIDER: ProviderChoice = "auto";

/** The default inline content limit: how much text a tool shows in one answer, in characters. */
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
	proxy: str(),
	ssrfAllowRanges: str(),
	cloudflareAccountId: str(),
	ninerouterUrl: str(),
	degoogUrl: str(),
	customSearchProviders: str(),
	providerBaseUrls: str(),
	browserCookies: str(),
	reviewSummaries: bool(),
});

/** The non-secret settings of a web search tools thing (see `WebSearchValues`). */
export type WebSearchValues = Static<typeof WebSearchValues>;

/** The fields of a change of the settings: each given replaces its own, each left out is kept. */
export const WebSearchChange = obj({
	provider: opt(ProviderChoice),
	searxngUrl: opt(str({ max: 500 })),
	maxInlineChars: opt(MaxInlineChars),
	proxy: opt(str({ max: 500 })),
	ssrfAllowRanges: opt(str({ max: 2_000 })),
	cloudflareAccountId: opt(str({ max: 200 })),
	ninerouterUrl: opt(str({ max: 500 })),
	degoogUrl: opt(str({ max: 500 })),
	customSearchProviders: opt(str({ max: 20_000 })),
	providerBaseUrls: opt(str({ max: 10_000 })),
	browserCookies: opt(str({ max: 100 })),
	reviewSummaries: opt(bool()),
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
		described(
			str({ min: 1, max: 100 }),
			'Search with this provider only (a provider name, a custom provider from Settings, or "auto"), instead of the configured one.',
		),
	),
	numResults: opt(described(int({ min: 1, max: 20 }), "Results per query, 5 by default, at most 20.")),
	recencyFilter: opt(described(RecencyFilter, "Only results from the last day, week, month or year.")),
	domainFilter: opt(
		described(
			arr(described(str({ min: 1, max: 200 }), "A domain to include, or `-example.com` to exclude."), { max: 20 }),
			"Limit results to these domains, or exclude them with a leading `-`.",
		),
	),
	model: opt(
		described(str({ min: 1, max: 200 }), "A model id for this call only, for OpenAI, xAI, Mistral or Gemini search."),
	),
	workflow: opt(
		described(
			oneOf("none", "auto-summary", "summary-review"),
			"`none` (the default) returns raw results; `auto-summary` adds a model-written summary (`summary-review` does the same: review the summary against the numbered sources).",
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

/** Who wrote a search answer's summary, or that no model key was configured. */
export const SummaryBy = oneOf("gemini", "openai", "deterministic");

/** Who wrote a search answer's summary (see `SummaryBy`). */
export type SummaryBy = Static<typeof SummaryBy>;

/** What a search tool call answers: one answer per query, and a summary when a workflow asked for one. */
export const SearchOutcome = obj({
	queries: arr(QueryAnswer),
	summary: opt(str()),
	summaryBy: opt(SummaryBy),
	summaryNote: opt(str()),
	review: opt(oneOf("approved", "cancelled", "expired")),
	reviewEdited: opt(bool()),
});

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
	prompt: opt(
		described(
			str({ min: 1, max: 4_000 }),
			"A question about a YouTube video, answered through Gemini API (needs a Gemini API key in Settings).",
		),
	),
	model: opt(described(str({ min: 1, max: 200 }), "A Gemini model id for `prompt` on a YouTube video.")),
	timestamp: opt(
		described(
			str({ min: 1, max: 40 }),
			'Extract frame(s) at this time or range: "85", "1:23", "1:23:45" or a range like "23:41-25:00" (YouTube or a local video).',
		),
	),
	frames: opt(
		described(
			int({ min: 1, max: 12 }),
			"Frames to extract (1–12): with a range spread across it, with a timestamp 5 s apart, alone across the whole video.",
		),
	),
});

/** What a fetch tool call takes (see `FetchArgs`). */
export type FetchArgs = Static<typeof FetchArgs>;

/** A directly fetched image: base64 bytes, its type and, when read from the bytes, its pixel size. */
export const FetchedImage = obj({
	data: str(),
	mimeType: str(),
	width: opt(int()),
	height: opt(int()),
});

/** A directly fetched image (see `FetchedImage`). */
export type FetchedImage = Static<typeof FetchedImage>;

/** One fetched page: its text (or image), or why it could not be read. */
export const FetchedPage = obj({
	url: str(),
	title: str(),
	content: str(),
	mimeType: opt(str()),
	error: opt(str()),
	image: opt(FetchedImage),
	images: opt(arr(FetchedImage)),
});

/** One fetched page (see `FetchedPage`). */
export type FetchedPage = Static<typeof FetchedPage>;

/** What a fetch tool call answers: one page per URL. */
export const FetchOutcome = obj({ pages: arr(FetchedPage) });

/** What a fetch tool call answers (see `FetchOutcome`). */
export type FetchOutcome = Static<typeof FetchOutcome>;

/** What a source check takes: the claim to gather evidence for, and how to search and read. */
export const SourceCheckArgs = obj({
	claim: described(str({ min: 1, max: 1_000 }), "The assertion to gather evidence for."),
	queries: opt(
		described(
			arr(described(str({ min: 1, max: 500 }), "One search query."), { min: 1, max: 8 }),
			"The search queries; the claim itself when left out, up to eight.",
		),
	),
	numResults: opt(described(int({ min: 1, max: 20 }), "Results per query, 5 by default; at most 20 sources in all.")),
	fetchContent: opt(described(bool(), "Read the top 5 pages so passages come with exact offsets in the page.")),
	recencyFilter: opt(described(RecencyFilter, "Only results from the last day, week, month or year.")),
	domainFilter: opt(
		described(
			arr(described(str({ min: 1, max: 200 }), "A domain to include, or `-example.com` to exclude."), { max: 20 }),
			"Limit results to these domains, or exclude them with a leading `-`.",
		),
	),
	provider: opt(
		described(
			str({ min: 1, max: 100 }),
			'Search with this provider only (a provider name, a custom provider from Settings, or "auto").',
		),
	),
	workflow: opt(
		described(
			oneOf("none", "summary-review"),
			"`none` (the default) returns the artifact directly; `summary-review` opens the claim in the Web Search review pane for the person to edit its assessment and keep or drop sources.",
		),
	),
});

/** What a source check takes (see `SourceCheckArgs`). */
export type SourceCheckArgs = Static<typeof SourceCheckArgs>;

/** How good a source is taken to be, from its URL. */
export const SourceQuality = oneOf("official_docs", "vendor_docs", "repo_issue", "blog", "forum", "news", "unknown");

/** How the evidence stands for the claim: never judged automatically, so `unclear` or `missing-evidence`. */
export const ClaimStatus = oneOf("supported", "contradicted", "unclear", "missing-evidence");

/** One source of the evidence: its rank, URL, title, snippet and what reading the page found. */
export const ResearchSource = obj({
	rank: int(),
	url: str(),
	title: str(),
	snippet: opt(str()),
	fetch_timestamp: opt(num()),
	content_hash: opt(str()),
	quality: SourceQuality,
	fetched: opt(bool()),
	fetch_error: opt(str()),
});

/** One passage of evidence: a snippet or a sentence of a fetched page, with its place in the page. */
export const ResearchPassage = obj({
	passage_id: str(),
	source_url: str(),
	source_rank: int(),
	text: str(),
	extraction_span: opt(obj({ start: int(), end: int() })),
	content_hash: opt(str()),
});

/** The assessment of the claim: status, the passages that bear on it and why. */
export const ClaimAssessment = obj({
	claim: str(),
	status: ClaimStatus,
	supporting_passages: arr(str()),
	contradicting_passages: arr(str()),
	rationale: str(),
	confidence: num(),
});

/** The research artifact a source check answers and stores. */
export const ResearchArtifact = obj({
	id: str(),
	type: lit("research"),
	timestamp: num(),
	query: str(),
	sources: arr(ResearchSource),
	passages: arr(ResearchPassage),
	claims: opt(arr(ClaimAssessment)),
	provider: opt(str()),
	summary: opt(str()),
	content_hash: opt(str()),
	filters: opt(obj({ recency: opt(RecencyFilter), domain_include: arr(str()), domain_exclude: arr(str()) })),
	errors: opt(arr(obj({ query: str(), error: str() }))),
});

/** The research artifact (see `ResearchArtifact`). */
export type ResearchArtifact = Static<typeof ResearchArtifact>;

/** What a source check answers: the artifact, with sources, passages and the claim's assessment. */
export const SourceCheckOutcome = obj({
	artifact: ResearchArtifact,
	review: opt(oneOf("approved", "cancelled", "expired")),
	reviewEdited: opt(bool()),
});

/** What a source check answers (see `SourceCheckOutcome`). */
export type SourceCheckOutcome = Static<typeof SourceCheckOutcome>;

/** What a web search tools thing is at its first values. */
export const FIRST_VALUES: WebSearchValues = {
	provider: DEFAULT_PROVIDER,
	searxngUrl: "",
	maxInlineChars: DEFAULT_MAX_INLINE_CHARS,
	proxy: "",
	ssrfAllowRanges: "",
	cloudflareAccountId: "",
	ninerouterUrl: "",
	degoogUrl: "",
	customSearchProviders: "",
	providerBaseUrls: "",
	browserCookies: "",
	reviewSummaries: true,
};

/**
 * The web search tools: which are switched off (state), the provider choice, SearXNG URL and inline size limit
 * (`WebSearchValues`), and which secrets exist (`keyed`; never their values), changed with Edit; Use gives the agents
 * the tools and the setter methods that run searches for them.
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
		proxy: str(),
		ssrfAllowRanges: str(),
		cloudflareAccountId: str(),
		ninerouterUrl: str(),
		degoogUrl: str(),
		customSearchProviders: str(),
		providerBaseUrls: str(),
		browserCookies: str(),
		reviewSummaries: bool(),
		keyed: arr(KeyedProvider),
	},
	methods: {
		/** One switch flipped in its value's transaction, the others kept: two at once both hold. Answers `disabled` then. */
		switchTool: method(obj({ tool: WebSearchSwitch, on: bool() }), Disabled),
		/** Changes the settings given, keeping the others, in the value's transaction. Answers the settings then. */
		configure: method(WebSearchChange, WebSearchValues),
		/**
		 * Saves `value` as the named secret's API key in this Pi's secret vault and answers which secrets exist now.
		 * The value goes to the vault, never into state, a log or an answer.
		 */
		setKey: method(obj({ provider: KeyedProvider, value: str({ min: 1, max: 4_000 }) }), arr(KeyedProvider)),
		/** Removes the named secret and answers which secrets exist now. */
		removeKey: method(obj({ provider: KeyedProvider }), arr(KeyedProvider)),
		/**
		 * Searches the web with the queries given using this thing's settings and saved keys. Runs on the server, so
		 * keys stay in the vault; failures come back in `error` per query.
		 */
		search: method(SearchArgs, SearchOutcome),
		/** Reads the URLs given using this thing's saved keys, on the server. Failures come back in `error` per page. */
		fetch: method(FetchArgs, FetchOutcome),
		/** Gathers evidence for a claim: searches, reads the top results and builds the research artifact. */
		sourceCheck: method(SourceCheckArgs, SourceCheckOutcome),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: [
				"disabled",
				"provider",
				"searxngUrl",
				"maxInlineChars",
				"proxy",
				"ssrfAllowRanges",
				"cloudflareAccountId",
				"ninerouterUrl",
				"degoogUrl",
				"customSearchProviders",
				"providerBaseUrls",
				"browserCookies",
				"reviewSummaries",
				"keyed",
			],
			atLeast: viewer,
		},
		use: {
			label: messages.message("tickUse"),
			for: "agents",
			gives: ["read", "search", "fetch", "sourceCheck"],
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
		proxy: opt(str({ max: 500 })),
		ssrfAllowRanges: opt(str({ max: 2_000 })),
		cloudflareAccountId: opt(str({ max: 200 })),
		ninerouterUrl: opt(str({ max: 500 })),
		degoogUrl: opt(str({ max: 500 })),
		customSearchProviders: opt(str({ max: 20_000 })),
		providerBaseUrls: opt(str({ max: 10_000 })),
		browserCookies: opt(str({ max: 100 })),
		reviewSummaries: opt(bool()),
	}),
	seed: { name: "Web Search", input: {} },
});

/** A web search tools thing's id. */
export type WebSearchToolsId = IdOf<typeof WebSearchToolsKind>;

/** A web search tools thing's id as a schema (see `WebSearchToolsKind`). */
export const WebSearchToolsId = str<WebSearchToolsId>();

// ---- Curator: reviewing a summary-review search in a session's side pane ----

/** One result in a curator draft: its text and whether the person kept it for the reviewed answer. */
export const CuratorResult = obj({
	title: str(),
	url: str(),
	snippet: str(),
	selected: bool(),
});

/** One result in a curator draft (see `CuratorResult`). */
export type CuratorResult = Static<typeof CuratorResult>;

/** One result a search found, before it enters a draft (selected by default). */
export const CuratorResultInput = obj({
	title: str(),
	url: str(),
	snippet: str(),
});

/** One result a search found (see `CuratorResultInput`). */
export type CuratorResultInput = Static<typeof CuratorResultInput>;

/** How a curator query stands: queued by the person, searching, answered or failed. */
export const CuratorQueryStatus = oneOf("pending", "searching", "done", "error");

/** How a curator query stands (see `CuratorQueryStatus`). */
export type CuratorQueryStatus = Static<typeof CuratorQueryStatus>;

/** One query in a curator draft: who asked it, the provider that answered, its answer, results and error. */
export const CuratorQuery = obj({
	id: str(),
	query: str(),
	provider: opt(str()),
	answer: opt(str()),
	results: arr(CuratorResult),
	error: opt(str()),
	status: CuratorQueryStatus,
	by: oneOf("agent", "person"),
});

/** One query in a curator draft (see `CuratorQuery`). */
export type CuratorQuery = Static<typeof CuratorQuery>;

/** One query as it enters a new draft (its answer, results and error from the search). */
export const CuratorQueryInput = obj({
	query: str(),
	provider: opt(str()),
	answer: opt(str()),
	results: arr(CuratorResultInput),
	error: opt(str()),
});

/** One query as it enters a new draft (see `CuratorQueryInput`). */
export type CuratorQueryInput = Static<typeof CuratorQueryInput>;

/** How a curator review stands: waiting for the person, returned, cancelled or timed out. */
export const CuratorStatus = oneOf("review", "submitted", "cancelled", "expired");

/** How a curator review stands (see `CuratorStatus`). */
export type CuratorStatus = Static<typeof CuratorStatus>;

/** A curator review of one search: its queries with selectable results, an editable summary and how it ended. */
export const CuratorDraft = obj({
	id: str(),
	createdAt: num(),
	expiresAt: num(),
	status: CuratorStatus,
	queries: arr(CuratorQuery),
	summary: str(),
	summaryBy: opt(SummaryBy),
	summaryNote: opt(str()),
	summaryEdited: bool(),
	regenerateRequested: bool(),
	outcomeAt: opt(num()),
});

/** A curator review of one search (see `CuratorDraft`). */
export type CuratorDraft = Static<typeof CuratorDraft>;

/** How a finished review ended: submitted, cancelled or expired. */
export const CuratorFinishedStatus = oneOf("submitted", "cancelled", "expired");

/** How a finished review ended (see `CuratorFinishedStatus`). */
export type CuratorFinishedStatus = Static<typeof CuratorFinishedStatus>;

/** One past review kept in a session's history. */
export const CuratorHistoryEntry = obj({
	id: str(),
	createdAt: num(),
	finishedAt: num(),
	status: CuratorFinishedStatus,
	queries: arr(CuratorQuery),
	summary: str(),
	summaryBy: opt(SummaryBy),
	summaryNote: opt(str()),
	summaryEdited: bool(),
});

/** One past review kept in a session's history (see `CuratorHistoryEntry`). */
export type CuratorHistoryEntry = Static<typeof CuratorHistoryEntry>;

/** A curator store's answer at a revision: the current draft (none between reviews) and the change count. */
export const CuratorSnapshot = obj({
	revision: int({ min: 0 }),
	draft: union([nul(), CuratorDraft]),
});

/** A curator store's answer (see `CuratorSnapshot`). */
export type CuratorSnapshot = Static<typeof CuratorSnapshot>;

/** The args of a curator store's `begin`: the first queries, their summary and when the review lapses. */
export const CuratorBeginArgs = obj({
	queries: arr(CuratorQueryInput),
	summary: str(),
	summaryBy: opt(SummaryBy),
	summaryNote: opt(str()),
	expiresAt: num(),
});

/** A new query the person adds in the review pane (provider omitted: auto). */
export const CuratorAddSearchArgs = obj({
	query: str({ min: 1, max: 500 }),
	provider: opt(str({ max: 100 })),
});

/** The args of `begin` (see `CuratorBeginArgs`). */
export type CuratorBeginArgs = Static<typeof CuratorBeginArgs>;

/** The args of `addSearch` (see `CuratorAddSearchArgs`). */
export type CuratorAddSearchArgs = Static<typeof CuratorAddSearchArgs>;

/** The args of `setSelected`: one result of a query, by index. */
export const CuratorSetSelectedArgs = obj({
	queryId: str(),
	index: int({ min: 0 }),
	selected: bool(),
});

/** The args of `setSummary`: the person's edited summary. */
export const CuratorSetSummaryArgs = obj({
	text: str({ max: 50_000 }),
});

/** The args of `submit`: the summary text going with the approval (the stored summary when omitted). */
export const CuratorSubmitArgs = obj({
	summary: opt(str({ max: 50_000 })),
});

/** The args of a store's `finishQuery`: what a person-added query answered. */
export const CuratorFinishQueryArgs = obj({
	id: str(),
	provider: opt(str()),
	answer: opt(str()),
	results: arr(CuratorResultInput),
	error: opt(str()),
});

/** The args of a store's `finishRegenerate`: the regenerated summary. */
export const CuratorFinishRegenerateArgs = obj({
	summary: str(),
	summaryBy: opt(SummaryBy),
	summaryNote: opt(str()),
});

/**
 * A session's curator review on the server: the active draft (while it waits and after it ended, until dismissed),
 * one object per session for every signed-in person let in on the session's agent thing and the session's own worker
 * and the server. Plain methods: the state is the draft; the methods change it.
 */
export const CuratorSession = webSearchPlugin.remote("curator", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: { draft: union([nul(), CuratorDraft]), history: arr(CuratorHistoryEntry) },
	methods: {
		/** Adds a query the person wrote; the waiting tool call searches it and answers its id. */
		addSearch: method(CuratorAddSearchArgs, str()),
		/** Keeps or drops result `index` of query `queryId`. */
		setSelected: method(CuratorSetSelectedArgs, nul()),
		/** Saves the person's edited summary. */
		setSummary: method(CuratorSetSummaryArgs, nul()),
		/** Asks for a summary regenerated from the selected results. */
		regenerate: method(obj({}), nul()),
		/** Approves the review: the waiting tool call returns this summary and the selected results. */
		submit: method(CuratorSubmitArgs, nul()),
		/** Cancels the review: the agent gets the unreviewed summary. */
		cancel: method(obj({}), nul()),
		/** Clears a finished review from the pane. */
		dismiss: method(obj({}), nul()),
	},
});
