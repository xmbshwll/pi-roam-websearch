// The web search tools kind on the server: its switches and settings (`WebSearchSettings`), its provider API keys (in
// Pi's Secrets under `WebSearchKeys` tokens, never in state), and the two methods that do the network work for the
// agents: `search` and `fetch`. Everything a model supplies (queries, URLs) is checked here: fetch targets pass the
// SSRF guard (`ssrf.ts`), URL input is JSON from the provider and never executed.

import { type Ctx, defineFacet, invalid, obj, opt, type PiRoamPrincipal, str } from "@earendil-works/pi-roam/v1";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	Disabled,
	FIRST_VALUES,
	type KeyedProvider,
	MaxInlineChars,
	ProviderChoice,
	WEB_SEARCH_SWITCHES,
	type WebSearchChange,
	type WebSearchSwitch,
	WebSearchToolsKind,
	type WebSearchValues,
} from "./contract.ts";
import { fetchPage } from "./extract.ts";
import { webSearchPlugin } from "./plugin.ts";
import { mapLimit } from "./provider-kit.ts";
import { KEYED_PROVIDERS } from "./provider-meta.ts";
import { normalizeSearxngUrl } from "./provider-searxng.ts";
import { type QueryAnswer, type SearchKeys, searchQueries } from "./search.ts";

/** The stored non-secret settings: every switch on and the first values until written. */
const WebSearchSettings = webSearchPlugin.thingValue(WebSearchToolsKind, "settings", {
	version: 1,
	schema: obj({
		disabled: Disabled,
		provider: ProviderChoice,
		searxngUrl: str(),
		maxInlineChars: MaxInlineChars,
	}),
	empty: { disabled: [], ...FIRST_VALUES },
});

/** The stored secret tokens, one per provider that has a key; the keys themselves live in Secrets. */
const WebSearchKeys = webSearchPlugin.thingValue(WebSearchToolsKind, "keys", {
	version: 1,
	schema: obj({
		exa: opt(str()),
		brave: opt(str()),
		tavily: opt(str()),
		perplexity: opt(str()),
		jina: opt(str()),
		firecrawl: opt(str()),
	}),
	empty: {},
});

/** The switches the kind knows among `names`, in its order (`manage` last), each once. */
const inOrder = (names: readonly string[]): WebSearchSwitch[] =>
	WEB_SEARCH_SWITCHES.filter((name) => names.includes(name));

/** Which keyed providers have a token saved, in the plugin's order. */
const keyedOf = (tokens: Partial<Record<KeyedProvider, string>>): KeyedProvider[] =>
	KEYED_PROVIDERS.filter((provider) => typeof tokens[provider] === "string" && tokens[provider] !== "");

/** Validates a SearXNG URL for storage: blank stays blank, else normalizes or refuses. */
function checkedSearxngUrl(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") return "";
	const normalized = normalizeSearxngUrl(trimmed);
	if (normalized === null) {
		throw invalid("args", `web-search: "${trimmed.slice(0, 120)}" is not an http(s) URL of a SearXNG instance`);
	}
	return normalized;
}

/** Validates a pasted API key: non-blank, one line, not absurdly long. */
function checkedKey(value: string): string {
	const trimmed = value.trim();
	if (trimmed === "") throw invalid("args", "web-search: the API key is blank");
	if (/[\r\n]/.test(trimmed)) throw invalid("args", "web-search: an API key is one line, with no line breaks");
	if (trimmed.length > 4_000) throw invalid("args", "web-search: the API key is longer than 4,000 characters");
	return trimmed;
}

export default defineFacet((host) => {
	thingServer(host, WebSearchToolsKind, {
		values: [WebSearchSettings, WebSearchKeys],
		implement: ({ thing, self }) => {
			const settings = WebSearchSettings.at(self, thing);
			const tokens = WebSearchKeys.at(self, thing);
			const current = (): WebSearchValues => settings.value.value;

			/** Reads the saved API keys for this one call; a key that can no longer be unlocked counts as absent. */
			const resolveKeys = async (context: Ctx<PiRoamPrincipal>): Promise<SearchKeys> => {
				const saved = tokens.value.value;
				const keys: SearchKeys = {};
				const present = keyedOf(saved);
				if (present.length === 0) return keys;
				const secrets = await context.get(Secrets, {});
				for (const provider of present) {
					const token = saved[provider]!;
					try {
						const key = await withSecret(
							secrets,
							{ thing, token },
							(bytes) => new TextDecoder().decode(bytes),
							context,
						);
						if (key !== "") keys[provider] = key;
					} catch {
						// The vault no longer holds it (removed, or a backup restored without its key): the provider runs unkeyed.
					}
				}
				return keys;
			};

			return {
				disabled: () => self.derive([settings.value], ([value]) => inOrder(value.disabled)),
				provider: () => self.derive([settings.value], ([value]) => value.provider),
				searxngUrl: () => self.derive([settings.value], ([value]) => value.searxngUrl),
				maxInlineChars: () => self.derive([settings.value], ([value]) => value.maxInlineChars),
				keyed: () => self.derive([tokens.value], ([value]) => keyedOf(value)),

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
					let answer: WebSearchValues = current();
					await settings.update((value) => {
						if (change.provider !== undefined) value.provider = change.provider;
						if (nextSearxng !== undefined) value.searxngUrl = nextSearxng;
						if (change.maxInlineChars !== undefined) value.maxInlineChars = change.maxInlineChars;
						answer = {
							provider: value.provider,
							searxngUrl: value.searxngUrl,
							maxInlineChars: value.maxInlineChars,
						};
						return value;
					}, ctx);
					return answer;
				},

				setKey: async ({ provider, value }, ctx) => {
					const key = checkedKey(value);
					const bytes = new TextEncoder().encode(key);
					const secrets = await ctx.get(Secrets, {});
					const existing = tokens.value.value[provider];
					let token: string;
					if (typeof existing === "string" && existing !== "") {
						await secrets.replace({ thing, token: existing, value: bytes }, ctx);
						token = existing;
					} else {
						token = await secrets.put({ thing, value: bytes }, ctx);
					}
					bytes.fill(0);
					await tokens.update((value) => {
						value[provider] = token;
						return value;
					}, ctx);
					return keyedOf(tokens.value.value);
				},

				removeKey: async ({ provider }, ctx) => {
					const existing = tokens.value.value[provider];
					if (typeof existing === "string" && existing !== "") {
						const secrets = await ctx.get(Secrets, {});
						await secrets.remove({ thing, token: existing }, ctx);
						await tokens.update((value) => {
							delete value[provider];
							return value;
						}, ctx);
					}
					return keyedOf(tokens.value.value);
				},

				search: async (args, ctx) => {
					const value = current();
					const keys = await resolveKeys(ctx);
					const provider = args.provider;
					const answers = await searchQueries(
						args.queries,
						{
							numResults: args.numResults ?? 5,
							...(args.recencyFilter === undefined ? {} : { recencyFilter: args.recencyFilter }),
							...(args.domainFilter === undefined ? {} : { domainFilter: args.domainFilter }),
							...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
						},
						{ provider: value.provider, searxngUrl: value.searxngUrl, keys },
						provider,
					);
					return {
						queries: answers.map((answer) => {
							const out: QueryAnswer = { query: answer.query, results: answer.results };
							if (answer.provider !== undefined) out.provider = answer.provider;
							if (answer.answer !== undefined) out.answer = answer.answer;
							if (answer.error !== undefined) out.error = answer.error;
							return out;
						}),
					};
				},

				fetch: async ({ urls, mode }, ctx) => {
					const pages = await mapLimit(urls, 3, (url) =>
						fetchPage(url, {
							mode: mode ?? "readable",
							...(ctx.abortSignal === undefined ? {} : { signal: ctx.abortSignal }),
						}),
					);
					return {
						pages: pages.map((page) => ({
							url: page.url,
							title: page.title,
							content: page.content,
							...(page.mimeType === undefined ? {} : { mimeType: page.mimeType }),
							...(page.error === undefined ? {} : { error: page.error }),
						})),
					};
				},
			};
		},
		making: async ({ thing, input }, ctx) => {
			const searxng = input.searxngUrl === undefined ? "" : checkedSearxngUrl(input.searxngUrl);
			await WebSearchSettings.start(
				thing,
				{
					disabled: inOrder(input.disabled ?? []),
					provider: input.provider ?? FIRST_VALUES.provider,
					searxngUrl: searxng,
					maxInlineChars: input.maxInlineChars ?? FIRST_VALUES.maxInlineChars,
				},
				ctx,
			);
			await WebSearchKeys.start(thing, {}, ctx);
		},
	});
});
