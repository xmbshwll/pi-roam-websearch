// The web search tools kind on the server: its switches and settings (`WebSearchSettings`), the provider API keys,
// GitHub token and secrets (in Pi's Secrets under `WebSearchKeys` tokens, never in state), and the methods that do the
// network work for the agents: `search` (with optional summary workflows), `fetch` (including PDFs, images, GitHub,
// YouTube, local files for sessions with Work on This device, and Gemini video questions) and `sourceCheck`. Every
// model-supplied value is checked here: fetch targets pass the SSRF guard (`ssrf.ts`), proxies and SSRF allow ranges
// come from Settings, and provider JSON is only ever data.

import { bool, type Ctx, defineFacet, invalid, obj, opt, type PiRoamPrincipal, str } from "@earendil-works/pi-roam/v1";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { thingAs, thingServer } from "@earendil-works/pi-roam/v1/server";
import { agentsHoldWork } from "@earendil-works/pi-roam/v1/server/control";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { validBrowserCookiesSetting } from "./chrome-cookies.ts";
import { CuratorStore } from "./contract.server.ts";
import {
	DEFAULT_MAX_INLINE_CHARS,
	Disabled,
	FIRST_VALUES,
	MaxInlineChars,
	ProviderChoice,
	type QueryAnswer,
	type ResearchArtifact,
	type SummaryBy,
	WEB_SEARCH_SWITCHES,
	type WebSearchChange,
	type WebSearchSwitch,
	WebSearchToolsKind,
	type WebSearchValues,
} from "./contract.ts";
import { type CuratorReviewOutcome, runCuratorReview, serveCurator } from "./curator.ts";
import { type CustomSearchConfig, parseCustomSearchConfigs } from "./custom-search.ts";
import { type FetchedPage, fetchPage } from "./extract.ts";
import { hasAdcCredentials } from "./gemini-adc.ts";
import { configureGeminiGateway, hasGeminiGateway } from "./gemini-api.ts";
import { configureNet, PROVIDER_BASES, validProxyUrl } from "./net.ts";
import { webSearchPlugin } from "./plugin.ts";
import { authorizePiProvider, discoverPiProviders } from "./provider-auth.ts";
import { isRecord, mapLimit } from "./provider-kit.ts";
import {
	KEYED_PROVIDERS,
	PROVIDER_CHOICES,
	type ProviderChoice as ProviderChoiceId,
	SECRET_NAMES,
	type SecretName,
} from "./provider-meta.ts";
import { normalizeSearxngUrl } from "./provider-searxng.ts";
import {
	type QueryAnswer as EngineAnswer,
	type QueryOptions,
	type SearchConfig,
	type SearchKeys,
	searchQueries,
} from "./search.ts";
import {
	buildResearchArtifact,
	collectEvidenceSources,
	withClaimAssessment,
	withReviewedArtifact,
} from "./source-check.ts";
import { parseAllowRanges } from "./ssrf.ts";
import { type SummaryOptions, summarizeSearch } from "./summary.ts";

/** The stored non-secret settings: every switch on and the first values until written. */
const WebSearchSettings = webSearchPlugin.thingValue(WebSearchToolsKind, "settings", {
	version: 7,
	schema: obj({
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
	}),
	empty: { disabled: [], ...FIRST_VALUES },
	// Version 2 added the source_check switch, 3 the last providers, 4 proxy/SSRF/endpoint/custom-provider settings,
	// 5 provider base URLs and browser cookies, 6 the Pi sign-in providers, 7 reviewSummaries: an older value keeps
	// its switches and settings; fields it predates start blank or at their default, a provider no longer offered
	// falls back to auto.
	migrate: (old, from) => {
		if (!Number.isInteger(from) || from < 1 || from > 6) {
			throw new Error(`pi-roam-websearch: unsupported settings version ${from}`);
		}
		const record = isRecord(old) ? old : {};
		const switches = Array.isArray(record.disabled)
			? record.disabled.filter(
					(name): name is WebSearchSwitch =>
						typeof name === "string" && (WEB_SEARCH_SWITCHES as readonly string[]).includes(name),
				)
			: [];
		const provider =
			typeof record.provider === "string" && (PROVIDER_CHOICES as readonly string[]).includes(record.provider)
				? (record.provider as ProviderChoiceId)
				: FIRST_VALUES.provider;
		const text = (key: keyof WebSearchValues): string =>
			typeof record[key] === "string" ? (record[key] as string) : "";
		return {
			disabled: switches,
			provider,
			searxngUrl: text("searxngUrl"),
			maxInlineChars:
				typeof record.maxInlineChars === "number" &&
				record.maxInlineChars >= 1_000 &&
				record.maxInlineChars <= 200_000
					? record.maxInlineChars
					: DEFAULT_MAX_INLINE_CHARS,
			proxy: text("proxy"),
			ssrfAllowRanges: text("ssrfAllowRanges"),
			cloudflareAccountId: text("cloudflareAccountId"),
			ninerouterUrl: text("ninerouterUrl"),
			degoogUrl: text("degoogUrl"),
			customSearchProviders: text("customSearchProviders"),
			providerBaseUrls: text("providerBaseUrls"),
			browserCookies: text("browserCookies"),
			reviewSummaries:
				typeof record.reviewSummaries === "boolean" ? record.reviewSummaries : FIRST_VALUES.reviewSummaries,
		};
	},
});

/** The stored secret tokens, one per saved key or token; the values themselves live in Secrets. */
const WebSearchKeys = webSearchPlugin.thingValue(WebSearchToolsKind, "keys", {
	version: 4,
	schema: obj({
		exa: opt(str()),
		brave: opt(str()),
		tavily: opt(str()),
		perplexity: opt(str()),
		jina: opt(str()),
		firecrawl: opt(str()),
		openai: opt(str()),
		gemini: opt(str()),
		xai: opt(str()),
		mistral: opt(str()),
		deepseek: opt(str()),
		ollama: opt(str()),
		kagi: opt(str()),
		bocha: opt(str()),
		valyu: opt(str()),
		you: opt(str()),
		linkup: opt(str()),
		parallel: opt(str()),
		anysearch: opt(str()),
		keenable: opt(str()),
		ceramic: opt(str()),
		tinyfish: opt(str()),
		searchinfinity: opt(str()),
		querit: opt(str()),
		degoog: opt(str()),
		ninerouter: opt(str()),
		cloudflare: opt(str()),
		tabstack: opt(str()),
		zai: opt(str()),
		baizhi: opt(str()),
		github: opt(str()),
	}),
	empty: {},
	// Versions 2–4 added providers' keys and the GitHub token: an older value keeps the tokens it had.
	migrate: (old, from) => {
		if (!Number.isInteger(from) || from < 1 || from > 3)
			throw new Error(`pi-roam-websearch: unsupported keys version ${from}`);
		const record = isRecord(old) ? old : {};
		const out: Record<string, string> = {};
		for (const name of SECRET_NAMES) {
			const value = record[name];
			if (typeof value === "string" && value !== "") out[name] = value;
		}
		return out;
	},
});

/** The switches the kind knows among `names`, in its order (`manage` last), each once. */
const inOrder = (names: readonly string[]): WebSearchSwitch[] =>
	WEB_SEARCH_SWITCHES.filter((name) => names.includes(name));

/** Which secrets have a token saved, in the plugin's order. */
const keyedOf = (tokens: Partial<Record<SecretName, string>>): SecretName[] =>
	SECRET_NAMES.filter((name) => typeof tokens[name] === "string" && tokens[name] !== "");

/** Validates a SearXNG URL for storage: blank stays blank, else normalizes or refuses. */
function checkedSearxngUrl(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") return "";
	const normalized = normalizeSearxngUrl(trimmed);
	if (normalized === null) {
		throw invalid(
			"args",
			`pi-roam-websearch: "${trimmed.slice(0, 120)}" is not an http(s) URL of a SearXNG instance`,
		);
	}
	return normalized;
}

/** Validates an optional endpoint URL setting: blank stays blank; http(s) only, normalized without a trailing slash. */
function checkedEndpointUrl(value: string, label: string): string {
	const trimmed = value.trim();
	if (trimmed === "") return "";
	let url: URL | undefined;
	try {
		url = new URL(trimmed);
	} catch {
		url = undefined;
	}
	if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
		throw invalid("args", `pi-roam-websearch: "${trimmed.slice(0, 120)}" is not an http(s) URL for ${label}`);
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Validates the proxy setting: blank turns it off; http(s) proxy URLs only. */
function checkedProxy(value: string): string {
	const trimmed = value.trim();
	if (!validProxyUrl(trimmed)) {
		throw invalid("args", `pi-roam-websearch: "${trimmed.slice(0, 120)}" is not an http(s) proxy URL`);
	}
	return trimmed;
}

/** Validates the SSRF allow ranges: comma- or whitespace-separated CIDRs; stored normalized with ", ". */
function checkedAllowRanges(value: string): string {
	const entries = value
		.split(/[\s,]+/)
		.map((entry) => entry.trim())
		.filter((entry) => entry !== "");
	if (entries.length === 0) return "";
	try {
		parseAllowRanges(entries);
	} catch (err) {
		throw invalid("args", `pi-roam-websearch: ${err instanceof Error ? err.message : String(err)}`);
	}
	return entries.join(", ");
}

/** Validates the custom search providers JSON: parsed here so a bad document is refused at once. */
function checkedCustomSearch(value: string): string {
	if (value.trim() === "") return "";
	try {
		parseCustomSearchConfigs(value);
	} catch (err) {
		throw invalid("args", `pi-roam-websearch: ${err instanceof Error ? err.message : String(err)}`);
	}
	return value.trim();
}

/** Validates `providerBaseUrls`: JSON object of provider name (or "exa-mcp", "github") → http(s) base URL. */
function checkedProviderBaseUrls(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") return "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (err) {
		throw invalid(
			"args",
			`pi-roam-websearch: providerBaseUrls is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
	if (!isRecord(parsed))
		throw invalid("args", "pi-roam-websearch: providerBaseUrls must be a JSON object of provider → base URL");
	const allowed = new Set([...Object.keys(PROVIDER_BASES), "x"]);
	for (const [name, raw] of Object.entries(parsed)) {
		if (!allowed.has(name)) {
			throw invalid(
				"args",
				`pi-roam-websearch: providerBaseUrls.${name} is not a provider (known: ${[...allowed].join(", ")})`,
			);
		}
		if (typeof raw !== "string")
			throw invalid("args", `pi-roam-websearch: providerBaseUrls.${name} must be a URL string`);
		let url: URL;
		try {
			url = new URL(raw.trim());
		} catch {
			throw invalid("args", `pi-roam-websearch: providerBaseUrls.${name} is not an http(s) URL`);
		}
		if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
			throw invalid("args", `pi-roam-websearch: providerBaseUrls.${name} is not an http(s) URL`);
		}
	}
	return trimmed;
}

/** Validates `browserCookies`: blank, "on", "<browser>" or "<browser>:<profile>". */
function checkedBrowserCookies(value: string): string {
	const trimmed = value.trim();
	if (!validBrowserCookiesSetting(trimmed)) {
		throw invalid(
			"args",
			`pi-roam-websearch: "${trimmed.slice(0, 60)}" is not a browser-cookie setting (use on, or chrome, brave, arc, chromium, helium, optionally :<profile>)`,
		);
	}
	return trimmed;
}

/** Parses the stored `providerBaseUrls` JSON into the net layer's map (already validated at configure). */
function baseUrlsOf(text: string): Readonly<Record<string, string>> {
	if (text.trim() === "") return {};
	try {
		const parsed = JSON.parse(text) as unknown;
		if (!isRecord(parsed)) return {};
		const out: Record<string, string> = {};
		for (const [name, value] of Object.entries(parsed)) {
			if (typeof value === "string" && value.trim() !== "") out[name] = value.trim();
		}
		return out;
	} catch {
		return {};
	}
}

/** Validates a pasted API key: non-blank, one line, not absurdly long. */
function checkedKey(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") throw invalid("args", "pi-roam-websearch: the API key is blank");
	if (/[\r\n]/.test(trimmed)) throw invalid("args", "pi-roam-websearch: an API key is one line, with no line breaks");
	if (trimmed.length > 4_000) throw invalid("args", "pi-roam-websearch: the API key is longer than 4,000 characters");
	return trimmed;
}

/** One image of a fetched page, as the contract's `FetchedPage` schema types it. */
type ContractImage = { data: string; mimeType: string; width?: number; height?: number };

/** One page of a fetch answer, as the contract's `FetchedPage` schema types it. */
type ContractPage = {
	url: string;
	title: string;
	content: string;
	mimeType?: string;
	error?: string;
	image?: ContractImage;
	images?: ContractImage[];
};

function toContractImage(image: FetchedPage["image"]): ContractImage | undefined {
	if (image === undefined) return undefined;
	return {
		data: image.data,
		mimeType: image.mimeType,
		...(image.width === undefined || image.height === undefined ? {} : { width: image.width, height: image.height }),
	};
}

/** Maps a fetched page to the contract's shape, leaving absent optional fields out. */
function toContractPage(page: FetchedPage): ContractPage {
	const out: ContractPage = {
		url: page.url,
		title: page.title,
		content: page.content,
		...(page.mimeType === undefined ? {} : { mimeType: page.mimeType }),
		...(page.error === undefined ? {} : { error: page.error }),
	};
	const single = toContractImage(page.image);
	if (single !== undefined) out.image = single;
	const images = (page.images ?? [])
		.map(toContractImage)
		.filter((image): image is ContractImage => image !== undefined);
	if (images.length > 0) out.images = images;
	return out;
}

/** Converts an engine answer into the contract's `QueryAnswer`, without undefined-valued optional fields. */
function toContractAnswer(answer: EngineAnswer): QueryAnswer {
	const out: QueryAnswer = { query: answer.query, results: answer.results };
	if (answer.provider !== undefined) out.provider = answer.provider;
	if (answer.answer !== undefined) out.answer = answer.answer;
	if (answer.error !== undefined) out.error = answer.error;
	return out;
}

export default defineFacet((host) => {
	serveCurator(host);
	thingServer(host, WebSearchToolsKind, {
		values: [WebSearchSettings, WebSearchKeys],
		implement: ({ thing, self }) => {
			const asModelProvider = thingAs(self, ModelProvider);
			const settings = WebSearchSettings.at(self, thing);
			const tokens = WebSearchKeys.at(self, thing);
			const current = (): WebSearchValues => settings.value.value;
			const savedTokens = (): Partial<Record<SecretName, string>> =>
				tokens.value.value as Partial<Record<SecretName, string>>;
			const savedKeyed = (): SecretName[] => keyedOf(savedTokens());

			/** Reads the saved secrets for this one call; one that can no longer be unlocked counts as absent. */
			const resolveSecrets = async (context: Ctx<PiRoamPrincipal>): Promise<Partial<Record<SecretName, string>>> => {
				const saved = savedTokens();
				const out: Partial<Record<SecretName, string>> = {};
				const present = keyedOf(saved);
				if (present.length === 0) return out;
				const secrets = await context.get(Secrets, {});
				for (const name of present) {
					const token = saved[name]!;
					try {
						const value = await withSecret(
							secrets,
							{ thing, token },
							(bytes) => new TextDecoder().decode(bytes),
							context,
						);
						if (value !== "") out[name] = value;
					} catch {
						// The vault no longer holds it (removed, or a backup restored without its key): the secret counts as absent.
					}
				}
				return out;
			};

			/** Only the provider keys out of the resolved secrets, as the search engine takes them. */
			const providerKeys = (resolved: Partial<Record<SecretName, string>>): SearchKeys => {
				const keys: SearchKeys = {};
				for (const provider of KEYED_PROVIDERS) {
					const value = resolved[provider];
					if (value !== undefined && value !== "") keys[provider] = value;
				}
				return keys;
			};

			/** Applies the network settings (proxy, SSRF allow ranges, base URLs) and answers the custom providers. */
			const applyNet = (
				value: WebSearchValues,
				resolved: Partial<Record<SecretName, string>>,
			): Readonly<Record<string, CustomSearchConfig>> => {
				configureNet({
					proxy: value.proxy,
					allowRanges: value.ssrfAllowRanges === "" ? [] : value.ssrfAllowRanges.split(/,\s*/),
					baseUrls: baseUrlsOf(value.providerBaseUrls),
				});
				configureGeminiGateway(resolved.cloudflare ?? process.env.CLOUDFLARE_API_KEY ?? undefined);
				try {
					return parseCustomSearchConfigs(value.customSearchProviders);
				} catch {
					return {};
				}
			};

			/** The search engine's configuration from the settings and resolved secrets. */
			const engineConfig = (
				value: WebSearchValues,
				resolved: Partial<Record<SecretName, string>>,
			): SearchConfig => ({
				provider: value.provider,
				searxngUrl: value.searxngUrl,
				keys: providerKeys(resolved),
				geminiAdc: hasAdcCredentials(),
				geminiGateway: hasGeminiGateway(),
				degoogUrl: value.degoogUrl,
				ninerouterUrl: value.ninerouterUrl,
				cloudflareAccountId: value.cloudflareAccountId,
				browserCookies: value.browserCookies,
				custom: applyNet(value, resolved),
			});

			const queryOptionsFor = (
				args: {
					numResults?: number;
					recencyFilter?: import("./contract.ts").RecencyFilter;
					domainFilter?: readonly string[];
					model?: string;
				},
				ctx: Ctx<PiRoamPrincipal>,
			): QueryOptions => ({
				numResults: args.numResults ?? 5,
				...(args.recencyFilter === undefined ? {} : { recencyFilter: args.recencyFilter }),
				...(args.domainFilter === undefined ? {} : { domainFilter: args.domainFilter }),
				...(args.model === undefined ? {} : { model: args.model }),
				...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
			});

			const summaryOptionsFor = (
				resolved: Partial<Record<SecretName, string>>,
				ctx: Ctx<PiRoamPrincipal>,
				model?: string,
			): SummaryOptions => ({
				...(resolved.gemini === undefined ? {} : { geminiKey: resolved.gemini }),
				...(resolved.openai === undefined ? {} : { openaiKey: resolved.openai }),
				geminiAdc: hasAdcCredentials(),
				geminiGateway: hasGeminiGateway(),
				...(model === undefined ? {} : { model }),
				...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
			});

			/** Runs the Web Search review pane while the worker's tool call waits, and returns how it ended. */
			const reviewInPane = async (
				ctx: Ctx<PiRoamPrincipal>,
				initial: {
					queries: readonly QueryAnswer[];
					summary: string;
					summaryBy?: SummaryBy;
					summaryNote?: string;
				},
				config: SearchConfig,
				queryOptions: QueryOptions,
				summaryOptions: SummaryOptions,
			): Promise<CuratorReviewOutcome> => {
				if (ctx.principal?.kind !== "worker")
					throw invalid("args", "pi-roam-websearch: a review needs a session worker");
				const store = await ctx.get(CuratorStore, { session: ctx.principal.session });
				try {
					return await runCuratorReview(store, ctx, {
						initialQueries: initial.queries,
						summary: initial.summary,
						...(initial.summaryBy === undefined ? {} : { summaryBy: initial.summaryBy }),
						...(initial.summaryNote === undefined ? {} : { summaryNote: initial.summaryNote }),
						search: async (query, provider) => {
							const [answer] = await searchQueries([query], queryOptions, config, provider);
							return answer === undefined
								? { query, results: [], error: "pi-roam-websearch: no search answer" }
								: toContractAnswer(answer);
						},
						summarize: async (selected) => {
							const regenerated = await summarizeSearch(selected, summaryOptions);
							return {
								summary: regenerated.summary,
								summaryBy: regenerated.summaryBy,
								...(regenerated.note === undefined ? {} : { note: regenerated.note }),
							};
						},
					});
				} finally {
					store.release();
				}
			};

			return {
				disabled: () => self.derive([settings.value], ([value]) => inOrder(value.disabled)),
				provider: () => self.derive([settings.value], ([value]) => value.provider),
				searxngUrl: () => self.derive([settings.value], ([value]) => value.searxngUrl),
				maxInlineChars: () => self.derive([settings.value], ([value]) => value.maxInlineChars),
				proxy: () => self.derive([settings.value], ([value]) => value.proxy),
				ssrfAllowRanges: () => self.derive([settings.value], ([value]) => value.ssrfAllowRanges),
				cloudflareAccountId: () => self.derive([settings.value], ([value]) => value.cloudflareAccountId),
				ninerouterUrl: () => self.derive([settings.value], ([value]) => value.ninerouterUrl),
				degoogUrl: () => self.derive([settings.value], ([value]) => value.degoogUrl),
				customSearchProviders: () => self.derive([settings.value], ([value]) => value.customSearchProviders),
				providerBaseUrls: () => self.derive([settings.value], ([value]) => value.providerBaseUrls),
				browserCookies: () => self.derive([settings.value], ([value]) => value.browserCookies),
				reviewSummaries: () => self.derive([settings.value], ([value]) => value.reviewSummaries),
				keyed: () => self.derive([tokens.value], () => savedKeyed()),

				switchTool: async ({ tool, on }, ctx) => {
					let written: WebSearchSwitch[] = [];
					await settings.update((value) => {
						const off = inOrder(value.disabled);
						written = inOrder(on ? off.filter((name) => name !== tool) : [...off, tool]);
						value.disabled = [...written];
						return value;
					}, ctx);
					return written;
				},

				configure: async (change: WebSearchChange, ctx) => {
					const nextSearxng = change.searxngUrl === undefined ? undefined : checkedSearxngUrl(change.searxngUrl);
					const nextProxy = change.proxy === undefined ? undefined : checkedProxy(change.proxy);
					const nextRanges =
						change.ssrfAllowRanges === undefined ? undefined : checkedAllowRanges(change.ssrfAllowRanges);
					const nextCloudflare =
						change.cloudflareAccountId === undefined
							? undefined
							: change.cloudflareAccountId.trim().slice(0, 200);
					const nextRouter =
						change.ninerouterUrl === undefined ? undefined : checkedEndpointUrl(change.ninerouterUrl, "9router");
					const nextDegoog =
						change.degoogUrl === undefined ? undefined : checkedEndpointUrl(change.degoogUrl, "degoog");
					const nextCustom =
						change.customSearchProviders === undefined
							? undefined
							: checkedCustomSearch(change.customSearchProviders);
					const nextBaseUrls =
						change.providerBaseUrls === undefined ? undefined : checkedProviderBaseUrls(change.providerBaseUrls);
					const nextCookies =
						change.browserCookies === undefined ? undefined : checkedBrowserCookies(change.browserCookies);
					let answer: WebSearchValues = current();
					await settings.update((value) => {
						if (change.provider !== undefined) value.provider = change.provider;
						if (nextSearxng !== undefined) value.searxngUrl = nextSearxng;
						if (change.maxInlineChars !== undefined) value.maxInlineChars = change.maxInlineChars;
						if (nextProxy !== undefined) value.proxy = nextProxy;
						if (nextBaseUrls !== undefined) value.providerBaseUrls = nextBaseUrls;
						if (nextCookies !== undefined) value.browserCookies = nextCookies;
						if (change.reviewSummaries !== undefined) value.reviewSummaries = change.reviewSummaries;
						if (nextRanges !== undefined) value.ssrfAllowRanges = nextRanges;
						if (nextCloudflare !== undefined) value.cloudflareAccountId = nextCloudflare;
						if (nextRouter !== undefined) value.ninerouterUrl = nextRouter;
						if (nextDegoog !== undefined) value.degoogUrl = nextDegoog;
						if (nextCustom !== undefined) value.customSearchProviders = nextCustom;
						const { disabled: _disabled, ...values } = value;
						answer = values;
						return value;
					}, ctx);
					return answer;
				},

				setKey: async ({ provider, value }, ctx) => {
					const key = checkedKey(value);
					const bytes = new TextEncoder().encode(key);
					const secrets = await ctx.get(Secrets, {});
					const existing = savedTokens()[provider];
					let token: string;
					if (typeof existing === "string" && existing !== "") {
						await secrets.replace({ thing, token: existing, value: bytes }, ctx);
						token = existing;
					} else {
						token = await secrets.put({ thing, value: bytes }, ctx);
					}
					bytes.fill(0);
					await tokens.update((value) => {
						(value as Record<string, string | undefined>)[provider] = token;
						return value;
					}, ctx);
					return savedKeyed();
				},

				removeKey: async ({ provider }, ctx) => {
					const existing = savedTokens()[provider];
					if (typeof existing === "string" && existing !== "") {
						const secrets = await ctx.get(Secrets, {});
						await secrets.remove({ thing, token: existing }, ctx);
						await tokens.update((value) => {
							delete (value as Record<string, string | undefined>)[provider];
							return value;
						}, ctx);
					}
					return savedKeyed();
				},

				search: async (args, ctx) => {
					const value = current();
					const resolved = await resolveSecrets(ctx);
					const config = engineConfig(value, resolved);
					// A session's agents may use the Pi's own model provider sign-ins (Codex, Kimi Code): discover them for
					// the `auto` chain and authorize one per search on demand.
					config.piProviders = await discoverPiProviders(asModelProvider, ctx);
					config.piAuth = (providerType, model) => authorizePiProvider(asModelProvider, ctx, providerType, model);
					const searchOptions = queryOptionsFor(args, ctx);
					const answers = await searchQueries(args.queries, searchOptions, config, args.provider);
					const queries = answers.map(toContractAnswer);
					const workflow = args.workflow ?? "none";
					if (workflow === "none") return { queries };
					const summaryOptions = summaryOptionsFor(resolved, ctx, args.model);
					const summary = await summarizeSearch(answers, summaryOptions);
					const reviewRequested =
						workflow === "summary-review" || (workflow === "auto-summary" && value.reviewSummaries === true);
					if (reviewRequested && ctx.principal?.kind === "worker") {
						// The person reviews the summary and sources in the session's Web Search review pane while this call
						// waits; their added queries run through the same settings and keys here.
						const reviewed = await reviewInPane(
							ctx,
							{
								queries,
								summary: summary.summary,
								summaryBy: summary.summaryBy,
								...(summary.note === undefined ? {} : { summaryNote: summary.note }),
							},
							config,
							searchOptions,
							summaryOptions,
						);
						return {
							queries: reviewed.queries,
							summary: reviewed.summary,
							...(reviewed.summaryBy === undefined ? {} : { summaryBy: reviewed.summaryBy }),
							...(reviewed.summaryNote === undefined ? {} : { summaryNote: reviewed.summaryNote }),
							review: reviewed.review,
							...(reviewed.reviewEdited === true ? { reviewEdited: true } : {}),
						};
					}
					const out: {
						queries: QueryAnswer[];
						summary?: string;
						summaryBy?: SummaryBy;
						summaryNote?: string;
					} = { queries, summary: summary.summary, summaryBy: summary.summaryBy };
					if (summary.note !== undefined) out.summaryNote = summary.note;
					return out;
				},

				fetch: async ({ urls, mode, prompt, model, timestamp, frames }, ctx) => {
					const value = current();
					const resolved = await resolveSecrets(ctx);
					applyNet(value, resolved);
					let allowLocal = false;
					if (ctx.principal?.kind === "worker") {
						try {
							allowLocal = await agentsHoldWork(ctx.principal.session, ctx);
						} catch {
							allowLocal = false;
						}
					}
					const geminiAdc = hasAdcCredentials();
					const pages = await mapLimit(urls, 3, (url) =>
						fetchPage(url, {
							mode: mode ?? "readable",
							...(prompt === undefined ? {} : { prompt }),
							...(model === undefined ? {} : { model }),
							...(timestamp === undefined ? {} : { timestamp }),
							...(frames === undefined ? {} : { frames }),
							...(resolved.gemini === undefined ? {} : { geminiKey: resolved.gemini }),
							geminiAdc,
							geminiGateway: hasGeminiGateway(),
							...(value.browserCookies === "" ? {} : { browserCookies: value.browserCookies }),
							allowLocal,
							...(resolved.github === undefined ? {} : { githubToken: resolved.github }),
							...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
						}),
					);
					configureNet({ proxy: value.proxy, allowRanges: [] });
					return { pages: pages.map(toContractPage) };
				},

				sourceCheck: async (args, ctx) => {
					const value = current();
					const resolved = await resolveSecrets(ctx);
					const config = engineConfig(value, resolved);
					const queries = (
						args.queries !== undefined && args.queries.length > 0 ? args.queries : [args.claim]
					).slice(0, 8);
					const searchOptions = queryOptionsFor(args, ctx);
					const answers = await searchQueries(queries, searchOptions, config, args.provider);
					const { results, errors } = collectEvidenceSources(answers);
					let fetched: FetchedPage[] = [];
					if (args.fetchContent === true && results.length > 0) {
						fetched = await mapLimit(
							results.slice(0, 5).map((result) => result.url),
							3,
							(url) =>
								fetchPage(url, {
									...(resolved.github === undefined ? {} : { githubToken: resolved.github }),
									...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
								}),
						);
					}
					const providerUsed = answers.find((answer) => answer.provider !== undefined)?.provider;
					const artifact = withClaimAssessment(
						buildResearchArtifact({
							query: args.claim,
							...(providerUsed === undefined ? {} : { provider: providerUsed }),
							results,
							fetched,
							...(args.recencyFilter === undefined ? {} : { recency: args.recencyFilter }),
							...(args.domainFilter === undefined ? {} : { domainFilter: args.domainFilter }),
							errors,
						}),
						[args.claim],
					);
					if (args.workflow === "summary-review" && ctx.principal?.kind === "worker") {
						const assessment = artifact.claims?.[0];
						const initialQuery: QueryAnswer = {
							query: args.claim,
							...(artifact.provider === undefined ? {} : { provider: artifact.provider }),
							results: artifact.sources.map((source) => ({
								title: source.title,
								url: source.url,
								snippet: source.snippet ?? "",
							})),
						};
						const summaryOptions = summaryOptionsFor(resolved, ctx);
						const reviewed = await reviewInPane(
							ctx,
							{
								queries: [initialQuery],
								summary: assessment?.rationale ?? artifact.summary ?? "",
							},
							config,
							searchOptions,
							summaryOptions,
						);
						if (reviewed.review === "approved") {
							const selectedUrls = reviewed.queries.flatMap((query) =>
								query.results.map((result) => result.url),
							);
							const finalArtifact = withReviewedArtifact(artifact as ResearchArtifact, {
								summary: reviewed.summary,
								selectedUrls,
							});
							return {
								artifact: finalArtifact,
								review: "approved" as const,
								...(reviewed.reviewEdited === true ? { reviewEdited: true } : {}),
							};
						}
						return { artifact: artifact as ResearchArtifact, review: reviewed.review };
					}
					return { artifact: artifact as ResearchArtifact };
				},
			};
		},
		making: async ({ thing, input }, ctx) => {
			const checked = (field: string, value: string | undefined, check: (v: string) => string): string => {
				if (value === undefined) return "";
				try {
					return check(value);
				} catch (err) {
					throw invalid(
						"args",
						`pi-roam-websearch: ${field}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			};
			await WebSearchSettings.start(
				thing,
				{
					disabled: inOrder(input.disabled ?? []),
					provider: input.provider ?? FIRST_VALUES.provider,
					searxngUrl: checked("searxngUrl", input.searxngUrl, checkedSearxngUrl),
					maxInlineChars: input.maxInlineChars ?? FIRST_VALUES.maxInlineChars,
					proxy: checked("proxy", input.proxy, checkedProxy),
					ssrfAllowRanges: checked("ssrfAllowRanges", input.ssrfAllowRanges, checkedAllowRanges),
					cloudflareAccountId: (input.cloudflareAccountId ?? "").trim(),
					ninerouterUrl: checked("ninerouterUrl", input.ninerouterUrl, (v) => checkedEndpointUrl(v, "9router")),
					degoogUrl: checked("degoogUrl", input.degoogUrl, (v) => checkedEndpointUrl(v, "degoog")),
					customSearchProviders: checked(
						"customSearchProviders",
						input.customSearchProviders,
						checkedCustomSearch,
					),
					providerBaseUrls: checked("providerBaseUrls", input.providerBaseUrls, checkedProviderBaseUrls),
					browserCookies: checked("browserCookies", input.browserCookies, checkedBrowserCookies),
					reviewSummaries: input.reviewSummaries ?? FIRST_VALUES.reviewSummaries,
				},
				ctx,
			);
			await WebSearchKeys.start(thing, {}, ctx);
		},
	});
});
