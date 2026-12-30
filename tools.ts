// The agents' web search tools (behind code mode): `search`, `fetch`, `content` and `source_check`. Search, fetch and
// source check run their network work on the server through the held thing's methods (`use.search`, `use.fetch`,
// `use.sourceCheck`), so API keys never reach the worker; the worker keeps the full answers in its bounded cache
// (`cache.ts`) for `content` to page through. Each answer is cut to the thing's inline limit (`maxInlineChars`) and
// names the responseId to read the rest. Fetched images ride along as image blocks beside the text.

import {
	arr,
	bool,
	type Context,
	described,
	int,
	invalid,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { ResponseCache, type StoredItem, type StoredResponse } from "./cache.ts";
import {
	FetchedImage,
	FetchMode,
	type FetchOutcome,
	QueryAnswer,
	RecencyFilter,
	ResearchArtifact,
	type SearchHit,
	type SearchOutcome,
	SourceCheckArgs,
	type SourceCheckOutcome,
} from "./contract.ts";
import { CONTENT_TOOL, FETCH_TOOL, SEARCH_TOOL, SOURCE_CHECK_TOOL } from "./own.ts";
import { PROVIDER_TITLES, type ProviderId } from "./provider-meta.ts";
import { formatSourceCheck } from "./source-check.ts";

/** The worker's stored responses, shared by the tools. */
const cache = new ResponseCache();

/** What the server-side held thing offers for one call (the `use` reference's methods, structurally). */
export type SearchRunner = {
	search(
		args: {
			queries: string[];
			provider?: string;
			numResults?: number;
			recencyFilter?: RecencyFilter;
			domainFilter?: string[];
			model?: string;
			workflow?: "none" | "auto-summary" | "summary-review";
		},
		context: Context,
	): Promise<SearchOutcome>;
	fetch(
		args: { urls: string[]; mode?: FetchMode; prompt?: string; model?: string; timestamp?: string; frames?: number },
		context: Context,
	): Promise<FetchOutcome>;
	sourceCheck(args: SourceCheckArgs, context: Context): Promise<SourceCheckOutcome>;
};

const ProviderLabel = (provider: string): string =>
	provider in PROVIDER_TITLES ? PROVIDER_TITLES[provider as ProviderId] : provider;

/** Combines `query` and `queries` (or `url` and `urls`): one or the other, never both; 1 to 5 entries. */
function oneOrMany(
	what: "query" | "url",
	plural: "queries" | "urls",
	single: string | undefined,
	many: readonly string[] | undefined,
	verb: string,
): string[] {
	if (single !== undefined && many !== undefined) {
		throw invalid("args", `pi-roam-websearch: pass ${what} or ${plural}, not both`);
	}
	const list = single !== undefined ? [single] : [...(many ?? [])];
	if (list.length === 0) throw invalid("args", `pi-roam-websearch: pass ${what} or ${plural} (up to five) to ${verb}`);
	if (list.length > 5) throw invalid("args", `pi-roam-websearch: at most five ${plural} per call`);
	const cleaned = list.map((entry) => entry.trim());
	if (cleaned.some((entry) => entry.length === 0)) throw invalid("args", `pi-roam-websearch: a ${what} is blank`);
	return cleaned;
}

/** Cuts `text` so it and `suffix` fit in `budget` characters, saying where the rest is. */
function fit(text: string, budget: number, suffix: string): { shown: string; cut: boolean } {
	if (text.length + suffix.length <= budget) return { shown: text, cut: false };
	const notice = `\n\n[…cut; read the rest with ${CONTENT_TOOL}]`;
	const room = Math.max(0, budget - suffix.length - notice.length);
	return { shown: text.slice(0, room) + notice, cut: true };
}

/** The `search` tool: queries the web through the held thing's server method and stores the full answers. */
export function searchTool(runner: SearchRunner, maxInlineChars: number) {
	return defineTool({
		name: SEARCH_TOOL,
		description:
			"Searches the web: pass `query` or `queries` (up to five, searched separately), optional `provider` (a name " +
			'like "brave" or "duckduckgo", or "auto"), `numResults` (1-20), `recencyFilter` (day, week, month, year), ' +
			"`domainFilter` (domains; prefix with `-` to exclude) and `model` (for OpenAI, xAI, Mistral or Gemini). Each " +
			"query answers the provider that answered and its results (title, url, snippet), plus a `responseId` to read " +
			"the full stored results with the content tool. When a provider fails the error says why and other providers " +
			"may answer in `auto`.",
		parameters: obj({
			query: opt(described(str({ min: 1, max: 500 }), "One search query.")),
			queries: opt(
				described(
					arr(described(str({ min: 1, max: 500 }), "One search query."), { min: 1, max: 5 }),
					"Several queries to search separately, at most five.",
				),
			),
			provider: opt(
				described(
					str({ min: 1, max: 100 }),
					'Search with this provider only (a provider name, a custom provider from Settings, or "auto" for the chain).',
				),
			),
			numResults: opt(described(int({ min: 1, max: 20 }), "Results per query, 5 by default, at most 20.")),
			recencyFilter: opt(described(RecencyFilter, "Only results from the last day, week, month or year.")),
			domainFilter: opt(
				described(
					arr(described(str({ min: 1, max: 200 }), "A domain to include, or -example.com to exclude."), {
						max: 20,
					}),
					"Limit results to these domains, or exclude them with a leading -.",
				),
			),
			model: opt(
				described(str({ min: 1, max: 200 }), "A model id for this call only (OpenAI, xAI, Mistral, Gemini)."),
			),
			workflow: opt(
				described(
					oneOf("none", "auto-summary", "summary-review"),
					"`none` (default) returns raw results; `auto-summary` adds a model-written summary (Gemini or OpenAI key, else a deterministic one); `summary-review` the same, for review against the numbered sources.",
				),
			),
		}),
		structuredOutputSchema: obj({
			responseId: str(),
			queries: arr(QueryAnswer),
			summary: opt(str()),
			summaryBy: opt(oneOf("gemini", "openai", "deterministic")),
			summaryNote: opt(str()),
			review: opt(oneOf("approved", "cancelled", "expired")),
			reviewEdited: opt(bool()),
		}),
		execute: async (args, _api, context) => {
			const queries = oneOrMany("query", "queries", args.query, args.queries, "search");
			const outcome = await runner.search(
				{
					queries,
					...(args.provider === undefined ? {} : { provider: args.provider }),
					...(args.numResults === undefined ? {} : { numResults: args.numResults }),
					...(args.recencyFilter === undefined ? {} : { recencyFilter: args.recencyFilter }),
					...(args.domainFilter === undefined ? {} : { domainFilter: args.domainFilter }),
					...(args.model === undefined ? {} : { model: args.model }),
					...(args.workflow === undefined ? {} : { workflow: args.workflow }),
				},
				context,
			);
			const items: StoredItem[] = outcome.queries.map((answer) => ({
				kind: "query",
				label: answer.query,
				text: storedQueryText(answer),
				...(answer.error === undefined ? {} : { error: answer.error }),
			}));
			const responseId = cache.put("search", items);
			const answers: QueryAnswer[] = outcome.queries.map((answer) => {
				const out: QueryAnswer = { query: answer.query, results: answer.results };
				if (answer.provider !== undefined) out.provider = answer.provider;
				if (answer.answer !== undefined) out.answer = answer.answer;
				if (answer.error !== undefined) out.error = answer.error;
				return out;
			});
			const text = searchText(responseId, answers, maxInlineChars, outcome);
			const structured = {
				responseId,
				queries: answers,
				...(outcome.summary === undefined ? {} : { summary: outcome.summary }),
				...(outcome.summaryBy === undefined ? {} : { summaryBy: outcome.summaryBy }),
				...(outcome.summaryNote === undefined ? {} : { summaryNote: outcome.summaryNote }),
				...(outcome.review === undefined ? {} : { review: outcome.review }),
				...(outcome.reviewEdited === true ? { reviewEdited: true } : {}),
			};
			return { output: [{ type: "text" as const, text }], structuredOutput: structured };
		},
	});
}

/** Adds numbered results (title, URL, snippet) to `lines`. */
function appendResultLines(lines: string[], results: readonly SearchHit[]): void {
	results.forEach((result, index) => {
		lines.push("", `${index + 1}. ${result.title}`, `   ${result.url}`);
		if (result.snippet) lines.push(`   ${result.snippet}`);
	});
}

/** The full text `content` returns for one stored query answer. */
function storedQueryText(answer: QueryAnswer): string {
	if (answer.error !== undefined && answer.results.length === 0 && answer.answer === undefined) return "";
	const lines: string[] = [];
	if (answer.provider !== undefined) lines.push(`Provider: ${ProviderLabel(answer.provider)}`);
	if (answer.answer !== undefined && answer.answer.trim() !== "") lines.push("", "Answer:", answer.answer.trim());
	appendResultLines(lines, answer.results);
	if (answer.error !== undefined) lines.push("", `Note: ${answer.error}`);
	return lines.join("\n").trim();
}

/** How a summary-review ended, as the summary's tag in the tool text; undefined when it was not reviewed. */
function reviewTag(outcome: Pick<SearchOutcome, "review" | "reviewEdited">): string | undefined {
	if (outcome.review === undefined) return undefined;
	if (outcome.review !== "approved") return `not reviewed: review ${outcome.review}`;
	return outcome.reviewEdited === true ? "reviewed and edited by person" : "reviewed by person";
}

function searchText(
	responseId: string,
	queries: readonly QueryAnswer[],
	maxInlineChars: number,
	outcome?: SearchOutcome,
): string {
	const footer = `\n\nresponseId: ${responseId} — call ${CONTENT_TOOL}({ responseId: "${responseId}", queryIndex: 0, offset: 0, limit: ${maxInlineChars} }) for the full stored results.`;
	const parts: string[] = [];
	if (outcome?.summary !== undefined) {
		const review = reviewTag(outcome);
		const tags = [
			...(outcome.summaryBy === undefined ? [] : [outcome.summaryBy]),
			...(review === undefined ? [] : [review]),
		];
		const by = tags.length === 0 ? "" : ` (${tags.join(", ")})`;
		const note = outcome.summaryNote === undefined ? "" : `\n[${outcome.summaryNote}]`;
		parts.push(`Summary${by}:\n${outcome.summary}${note}`);
	}
	for (const answer of queries) {
		if (answer.error !== undefined && answer.results.length === 0) {
			parts.push(`Search "${answer.query}" failed: ${answer.error}`);
			continue;
		}
		const provider = answer.provider === undefined ? "" : ` · ${ProviderLabel(answer.provider)}`;
		const lines = [`"${answer.query}"${provider} — ${answer.results.length} result(s)`];
		if (answer.answer !== undefined && answer.answer.trim() !== "") {
			lines.push("", "Answer:", answer.answer.trim());
		}
		appendResultLines(lines, answer.results);
		parts.push(lines.join("\n"));
	}
	const body = parts.join("\n\n");
	const { shown } = fit(body, maxInlineChars, footer);
	return shown + footer;
}

/** The `fetch` tool: reads URLs through the held thing's server method and stores the full pages. */
export function fetchTool(runner: SearchRunner, maxInlineChars: number) {
	return defineTool({
		name: FETCH_TOOL,
		description:
			"Reads a URL: pass `url` or `urls` (up to five http(s) URLs), optional `mode` (`readable`, the default, " +
			"returns readable Markdown; `raw` returns the exact textual body). Reads ordinary pages (HTML, text, JSON); " +
			"PDFs as text; images directly; GitHub repositories, files, issues and pull requests; YouTube captions as a " +
			"transcript, or with `prompt` and a Gemini API key Gemini's answer about the video. Loopback and private " +
			"network addresses are refused. Answers each page's title and text (cut to the inline limit), images as image " +
			"blocks, and a `responseId` to page through the full text with the content tool.",
		parameters: obj({
			url: opt(described(str({ min: 1, max: 2_000 }), "One http(s) URL to read.")),
			urls: opt(
				described(
					arr(described(str({ min: 1, max: 2_000 }), "One http(s) URL to read."), { min: 1, max: 5 }),
					"Several URLs to read, at most five.",
				),
			),
			mode: opt(described(FetchMode, "`readable` (the default) returns Markdown; `raw` returns the textual body.")),
			prompt: opt(
				described(
					str({ min: 1, max: 4_000 }),
					"A question about a YouTube video, answered by Gemini API (needs a Gemini API key in Settings).",
				),
			),
			model: opt(described(str({ min: 1, max: 200 }), "A Gemini model id for `prompt` on a YouTube video.")),
			timestamp: opt(
				described(
					str({ min: 1, max: 40 }),
					'Extract frame(s) at a time or range: "85", "1:23", "1:23:45" or "23:41-25:00" (YouTube or a local video).',
				),
			),
			frames: opt(
				described(
					int({ min: 1, max: 12 }),
					"Frames to extract (1–12): with a range spread across it, with a timestamp 5 s apart, alone across the whole video.",
				),
			),
		}),
		structuredOutputSchema: obj({
			responseId: str(),
			urls: arr(
				obj({
					url: str(),
					title: str(),
					content: str(),
					error: opt(str()),
					image: opt(FetchedImage),
					images: opt(arr(FetchedImage)),
				}),
			),
		}),
		execute: async (args, _api, context) => {
			const urls = oneOrMany("url", "urls", args.url, args.urls, "fetch");
			const outcome = await runner.fetch(
				{
					urls,
					...(args.mode === undefined ? {} : { mode: args.mode }),
					...(args.prompt === undefined ? {} : { prompt: args.prompt }),
					...(args.model === undefined ? {} : { model: args.model }),
					...(args.timestamp === undefined ? {} : { timestamp: args.timestamp }),
					...(args.frames === undefined ? {} : { frames: args.frames }),
				},
				context,
			);
			const items: StoredItem[] = outcome.pages.map((page) => ({
				kind: "url",
				label: page.url,
				text: page.content,
				...(page.error === undefined ? {} : { error: page.error }),
			}));
			const responseId = cache.put("fetch", items);
			const pages = outcome.pages.map((page) => {
				const out: ToolPage = {
					url: page.url,
					title: page.title,
					content: page.content,
					...(page.error === undefined ? {} : { error: page.error }),
				};
				if (page.image !== undefined) out.image = page.image;
				if (page.images !== undefined) out.images = page.images;
				return out;
			});
			const text = fetchText(responseId, pages, maxInlineChars);
			const images = pages.flatMap(pageImages);
			return {
				output: [{ type: "text" as const, text }, ...images],
				structuredOutput: { responseId, urls: pages },
			};
		},
	});
}

type ToolPage = {
	url: string;
	title: string;
	content: string;
	error?: string;
	image?: { data: string; mimeType: string; width?: number; height?: number };
	images?: Array<{ data: string; mimeType: string; width?: number; height?: number }>;
};

function imageBlock(image: { data: string; mimeType: string }) {
	return { type: "image" as const, data: image.data, mimeType: image.mimeType };
}

function pageImages(page: ToolPage) {
	return [...(page.image === undefined ? [] : [imageBlock(page.image)]), ...(page.images ?? []).map(imageBlock)];
}

function pageHead(page: ToolPage): string {
	return page.title.trim() === "" ? page.url : `${page.title.trim()}\n${page.url}`;
}

function fetchText(responseId: string, pages: readonly ToolPage[], maxInlineChars: number): string {
	const footer = `\n\nresponseId: ${responseId} — call ${CONTENT_TOOL}({ responseId: "${responseId}", urlIndex: 0, offset: 0, limit: ${maxInlineChars} }) to read more of a page.`;
	const blocks: string[] = [];
	let budget = Math.max(0, maxInlineChars - footer.length);
	for (const [index, page] of pages.entries()) {
		if (page.error !== undefined) {
			blocks.push(`[${index}] ${page.url}\nFetch failed: ${page.error}`);
			continue;
		}
		const head = `[${index}] ${pageHead(page)}\n\n`;
		const room = Math.max(0, budget - head.length);
		const { shown } = fit(page.content, room, "");
		blocks.push(head + shown);
		budget = Math.max(0, budget - head.length - shown.length);
	}
	return blocks.join("\n\n") + footer;
}

/** The `source_check` tool: gathers evidence for a claim through the held thing's server method and stores the artifact. */
export function sourceCheckTool(runner: SearchRunner, maxInlineChars: number) {
	return defineTool({
		name: SOURCE_CHECK_TOOL,
		description:
			"Gathers evidence for a claim: pass `claim` (the assertion to check), optional `queries` (search queries; the " +
			"claim itself when left out; up to eight), `numResults` (per query; at most 20 sources in all), " +
			"`fetchContent: true` (read the top 5 pages so passages have exact offsets), `recencyFilter`, `domainFilter`, " +
			"`provider` and `workflow` (`summary-review` opens the claim in the Web Search review pane). Returns a research " +
			"artifact with deduplicated sources, passages (snippets and the page " +
			"sentences that share the most words with the claim, with their offsets and SHA-256 hashes) and an " +
			"assessment (`unclear` when passages were found, `missing-evidence` when none were). The tool never judges " +
			"support or contradiction: review the cited passages. A `responseId` reads the full JSON artifact with the " +
			"content tool.",
		parameters: SourceCheckArgs,
		structuredOutputSchema: obj({
			responseId: str(),
			artifact: ResearchArtifact,
			review: opt(oneOf("approved", "cancelled", "expired")),
			reviewEdited: opt(bool()),
		}),
		execute: async (args, _api, context) => {
			const outcome = await runner.sourceCheck(args, context);
			const artifact = outcome.artifact;
			const responseId = cache.put("source_check", [
				{ kind: "claim", label: artifact.query, text: JSON.stringify(artifact, null, 2) },
			]);
			let text = formatSourceCheck(artifact, { responseId, contentTool: CONTENT_TOOL });
			const review = reviewTag(outcome);
			if (review !== undefined) text += `\n\nReview: ${review}`;
			if (text.length > maxInlineChars) {
				const notice = `\n\n[…cut; read the full artifact with ${CONTENT_TOOL}({ responseId: "${responseId}", offset: 0 })]`;
				text = text.slice(0, Math.max(0, maxInlineChars - notice.length)) + notice;
			}
			return {
				output: [{ type: "text" as const, text }],
				structuredOutput: {
					responseId,
					artifact,
					...(outcome.review === undefined ? {} : { review: outcome.review }),
					...(outcome.reviewEdited === true ? { reviewEdited: true } : {}),
				},
			};
		},
	});
}

/** What `content` takes. */
const ContentParams = obj({
	responseId: described(
		str({ min: 1, max: 100 }),
		"The responseId an earlier search, fetch or source_check answered.",
	),
	queryIndex: opt(described(int({ min: 0 }), "Pick the stored query at this index (0-based).")),
	query: opt(described(str({ min: 1, max: 500 }), "Pick the stored query with this exact text.")),
	urlIndex: opt(described(int({ min: 0 }), "Pick the stored URL at this index (0-based).")),
	url: opt(described(str({ min: 1, max: 2_000 }), "Pick the stored URL with this address.")),
	offset: opt(described(int({ min: 0 }), "Start at this character; 0 by default.")),
	limit: opt(described(int({ min: 1, max: 200_000 }), "Characters to return; at most the inline limit.")),
	findText: opt(described(str({ min: 1, max: 500 }), "Find this text instead of returning a slice.")),
	findMode: opt(described(oneOf("case-insensitive", "exact"), "How findText matches; case-insensitive by default.")),
});

/** What `content` takes (see `ContentParams`). */
type ContentArgs = Static<typeof ContentParams>;

/** One stored item's row in a listing. */
type ListedItem = { index: number; label: string; chars: number; error?: string };

/** One text match. */
type FoundMatch = { item: number; label: string; offset: number; excerpt: string };

/** What `content` answers as structured output. */
type ContentValue = {
	responseId: string;
	kind: "search" | "fetch" | "source_check" | "none";
	found: "none" | "list" | "slice" | "matches" | "error";
	text: string;
	items?: ListedItem[];
	item?: number;
	label?: string;
	offset?: number;
	total?: number;
	more?: boolean;
	matches?: FoundMatch[];
};

function contentReply(value: ContentValue) {
	return { output: [{ type: "text" as const, text: value.text }], structuredOutput: value };
}

/** The `content` tool: reads more of a stored search, fetch or source_check answer by its responseId. */
export function contentTool(maxInlineChars: number) {
	return defineTool({
		name: CONTENT_TOOL,
		description:
			"Reads stored results from an earlier search, fetch or source_check: pass its `responseId`. Pick a stored " +
			"query with `queryIndex` (or `query`, its text) or a fetched page with `urlIndex` (or `url`); a call with one " +
			"of them needs no picker. A source check has one stored artifact (JSON): read it with offset/limit or " +
			"findText, no picker. `offset` and `limit` page through the text (limit at most the inline limit, " +
			`${maxInlineChars} characters by default); \`findText\` instead returns the passages that match ` +
			'(case-insensitive, or `findMode: "exact"`) with their offsets. Without a picker, a response of several ' +
			"items lists them.",
		parameters: ContentParams,
		structuredOutputSchema: obj({
			responseId: str(),
			kind: oneOf("search", "fetch", "source_check", "none"),
			found: oneOf("none", "list", "slice", "matches", "error"),
			text: str(),
			items: opt(arr(obj({ index: int(), label: str(), chars: int(), error: opt(str()) }))),
			item: opt(int()),
			label: opt(str()),
			offset: opt(int()),
			total: opt(int()),
			more: opt(bool()),
			matches: opt(arr(obj({ item: int(), label: str(), offset: int(), excerpt: str() }))),
		}),
		replay: "safe",
		execute: async (args, _api, _context) => {
			const stored = cache.get(args.responseId);
			if (stored === undefined) {
				const text = `No stored results for responseId "${args.responseId}". They are kept for the life of this session's worker; search or fetch again for a new responseId.`;
				return contentReply({ responseId: args.responseId, kind: "none", found: "none", text });
			}
			if (args.findText !== undefined && (args.offset !== undefined || args.limit !== undefined)) {
				throw invalid("args", "pi-roam-websearch: findText cannot be combined with offset or limit");
			}
			if (args.limit !== undefined && args.limit > maxInlineChars) {
				throw invalid(
					"args",
					`pi-roam-websearch: limit is at most ${maxInlineChars}; use offset to read the next piece`,
				);
			}
			if (args.queryIndex !== undefined && args.query !== undefined) {
				throw invalid("args", "pi-roam-websearch: pass queryIndex or query, not both");
			}
			if (args.urlIndex !== undefined && args.url !== undefined) {
				throw invalid("args", "pi-roam-websearch: pass urlIndex or url, not both");
			}
			const hasQueryPicker = args.queryIndex !== undefined || args.query !== undefined;
			const hasUrlPicker = args.urlIndex !== undefined || args.url !== undefined;
			if (stored.kind === "search" && hasUrlPicker) {
				throw invalid(
					"args",
					`pi-roam-websearch: responseId "${args.responseId}" holds search results; use queryIndex or query`,
				);
			}
			if (stored.kind === "fetch" && hasQueryPicker) {
				throw invalid(
					"args",
					`pi-roam-websearch: responseId "${args.responseId}" holds fetched pages; use urlIndex or url`,
				);
			}
			if (stored.kind === "source_check" && (hasQueryPicker || hasUrlPicker)) {
				throw invalid(
					"args",
					`pi-roam-websearch: responseId "${args.responseId}" holds a source check; no picker: use offset/limit or findText`,
				);
			}
			return contentReply(readContent(stored, args, maxInlineChars));
		},
	});
}

/** Picks one stored item for `args`, or says why the pick fails. */
function pickItem(
	stored: StoredResponse,
	args: ContentArgs,
): { index: number; item: StoredItem } | { problem: string } | undefined {
	if (stored.kind === "source_check") {
		return stored.items.length === 1 ? { index: 0, item: stored.items[0]! } : undefined;
	}
	let index: number | undefined;
	let label: string | undefined;
	if (stored.kind === "search") {
		index = args.queryIndex;
		label = args.query;
	} else {
		index = args.urlIndex;
		label = args.url;
	}
	const noun = stored.kind === "search" ? "query" : "URL";
	let chosen: number | undefined;
	if (index !== undefined) {
		if (index >= stored.items.length) {
			return {
				problem: `Index ${index} is out of range: responseId "${args.responseId}" holds ${stored.items.length} item(s).`,
			};
		}
		chosen = index;
	} else if (label !== undefined) {
		const wanted = label.trim();
		chosen = stored.items.findIndex((item) => item.label.trim() === wanted);
		if (chosen < 0) {
			const needle = wanted.toLowerCase();
			chosen = stored.items.findIndex((item) => item.label.trim().toLowerCase() === needle);
		}
		if (chosen < 0) {
			const listing = stored.items.map((item, at) => `[${at}] ${item.label}`).join("; ");
			return {
				problem: `No stored ${noun} matches "${wanted}" in responseId "${args.responseId}". Stored: ${listing}`,
			};
		}
	}
	const picked = chosen ?? (stored.items.length === 1 ? 0 : undefined);
	if (picked === undefined) return undefined;
	return { index: picked, item: stored.items[picked]! };
}

function pickerHint(stored: StoredResponse, index: number): string {
	if (stored.kind === "search") return `queryIndex: ${index}`;
	if (stored.kind === "fetch") return `urlIndex: ${index}`;
	return "";
}

function pickerFor(stored: StoredResponse, args: ContentArgs): number | string | undefined {
	if (stored.kind === "search") return args.queryIndex ?? args.query;
	if (stored.kind === "fetch") return args.urlIndex ?? args.url;
	return undefined;
}

function readContent(stored: StoredResponse, args: ContentArgs, maxInlineChars: number): ContentValue {
	const base = { responseId: args.responseId, kind: stored.kind };
	const picked = pickItem(stored, args);
	if (picked !== undefined && "problem" in picked) {
		return { ...base, found: "error", text: picked.problem };
	}
	const picker = pickerFor(stored, args);

	if (args.findText !== undefined) {
		const targets: { index: number; item: StoredItem }[] =
			picked === undefined
				? stored.items.map((item, index) => ({ index, item }))
				: [{ index: picked.index, item: picked.item }];
		const matches = findMatches(targets, args.findText, args.findMode === "exact");
		if (matches.length === 0) {
			const where =
				picked === undefined ? `responseId "${args.responseId}"` : `[${picked.index}] ${picked.item.label}`;
			return {
				...base,
				found: "matches",
				text: `No ${args.findMode === "exact" ? "exact " : ""}matches for "${args.findText}" in ${where}.`,
				matches: [],
			};
		}
		const capped = matches.slice(0, 20);
		const lines = [
			`Matches for "${args.findText}" (${matches.length}${matches.length > capped.length ? `, first ${capped.length} shown` : ""}):`,
			...capped.map((match) => `[${match.item}] ${match.label} @${match.offset}: …${match.excerpt}…`),
		];
		return {
			...base,
			found: "matches",
			text: lines.join("\n"),
			matches: capped,
		};
	}

	if (picked === undefined && picker === undefined) {
		if (args.offset !== undefined || args.limit !== undefined) {
			const text = `responseId "${args.responseId}" holds ${stored.items.length} items; pick one with ${stored.kind === "search" ? "queryIndex or query" : "urlIndex or url"} before paging.`;
			return { ...base, found: "error", text };
		}
		const listed: ListedItem[] = stored.items.map((item, index) => ({
			index,
			label: item.label,
			chars: item.text.length,
			...(item.error === undefined ? {} : { error: item.error }),
		}));
		const lines = [
			`responseId "${args.responseId}" holds ${stored.items.length} stored ${stored.kind === "search" ? "queries" : "URLs"}:`,
			...listed.map(
				(row) =>
					`[${row.index}] ${row.label} — ${row.chars} characters${row.error === undefined ? "" : ` (failed: ${row.error})`}`,
			),
			`Pass ${stored.kind === "search" ? "queryIndex (or query)" : "urlIndex (or url)"} to read one, or findText to search them all.`,
		];
		return { ...base, found: "list", text: lines.join("\n"), items: listed };
	}

	if (picked === undefined) {
		return { ...base, found: "error", text: "Pick a stored item first." };
	}
	const { index, item } = picked;
	if (item.error !== undefined && item.text === "") {
		return {
			...base,
			found: "error",
			text: `[${index}] ${item.label} is a failed entry: ${item.error}`,
			item: index,
			label: item.label,
			total: 0,
		};
	}
	const total = item.text.length;
	const start = args.offset ?? 0;
	if (start > total) {
		return {
			...base,
			found: "error",
			text: `Offset ${start} is past the end of [${index}] ${item.label} (${total} characters).`,
			item: index,
			label: item.label,
			offset: start,
			total,
		};
	}
	const limit = Math.min(args.limit ?? maxInlineChars, maxInlineChars);
	const end = Math.min(total, start + limit);
	const slice = item.text.slice(start, end);
	const more = end < total;
	const header = `[${index}] ${item.label} — characters ${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`;
	const errorNote = item.error === undefined ? "" : `\nNote: ${item.error}`;
	const hint = pickerHint(stored, index);
	const moreNote = more
		? `\n\n[More: call ${CONTENT_TOOL}({ responseId: "${args.responseId}", ${hint === "" ? "" : `${hint}, `}offset: ${end}, limit: ${limit} })]`
		: "";
	const text = `${header}${errorNote}\n\n${slice}${moreNote}`;
	return {
		...base,
		found: "slice",
		text,
		item: index,
		label: item.label,
		offset: start,
		total,
		more,
	};
}

/** All occurrences of `needle` in the target items (at most one past the output cap), each with a short excerpt. */
function findMatches(
	targets: readonly { index: number; item: StoredItem }[],
	needle: string,
	exact: boolean,
): FoundMatch[] {
	const matches: FoundMatch[] = [];
	const haystackNeedle = exact ? needle : needle.toLowerCase();
	for (const { index, item } of targets) {
		const text = item.text;
		if (text === "") continue;
		const haystack = exact ? text : text.toLowerCase();
		let from = 0;
		while (matches.length < 21) {
			const at = haystack.indexOf(haystackNeedle, from);
			if (at < 0) break;
			const start = Math.max(0, at - 120);
			const end = Math.min(text.length, at + needle.length + 120);
			const excerpt = text.slice(start, end).replace(/\s+/g, " ").trim();
			matches.push({ item: index, label: item.label, offset: at, excerpt });
			from = at + Math.max(1, needle.length);
		}
	}
	return matches;
}
