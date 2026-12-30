// Gemini Web through a signed-in browser's cookies: reads the app page for its at token, posts the prompt to
// StreamGenerate with the model header, and parses the streamed answer. Used by the `gemini-web` search provider (and
// YouTube / local-video prompts when no Gemini API key or ADC is available). Adapted from pi-web-access's
// `gemini-web.ts` (MIT, (c) Nico Bailon).

import { type CookieMap, getGeminiWebCookies } from "./chrome-cookies.ts";
import { netFetch } from "./net.ts";
import {
	domainFilters,
	matchesDomainFilters,
	type SearchOptions,
	type SearchResponse,
	withTimeout,
} from "./provider-kit.ts";

const GEMINI_APP_URL = "https://gemini.google.com/app";
const GEMINI_STREAM_GENERATE_URL =
	"https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate";
const MODEL_HEADER_NAME = "x-goog-ext-525001261-jspb";
/** The Gemini Web model used when a call names none. */
export const DEFAULT_GEMINI_WEB_MODEL = "gemini-3.1-pro";
const MODEL_HEADERS: Record<string, string> = {
	[DEFAULT_GEMINI_WEB_MODEL]: '[1,null,null,null,"9d8ca3786ebdfbea",null,null,0,[4]]',
	"gemini-2.5-pro": '[1,null,null,null,"4af6c7f5da75d65d",null,null,0,[4]]',
	"gemini-2.5-flash": '[1,null,null,null,"9ec249fc9ad08861",null,null,0,[4]]',
};
const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const WEB_TIMEOUT_MS = 120_000;

type CookieCache = { preference: string; cookies: CookieMap; at: number };
let cookieCache: CookieCache | undefined;
const COOKIE_TTL_MS = 5 * 60_000;

/** Reads (and caches for five minutes) the Gemini cookies for a `browserCookies` setting value. */
export async function geminiWebCookies(preference: string): Promise<CookieMap> {
	if (
		cookieCache !== undefined &&
		cookieCache.preference === preference &&
		Date.now() - cookieCache.at < COOKIE_TTL_MS
	) {
		return cookieCache.cookies;
	}
	const read = await getGeminiWebCookies(preference);
	if (!read.ok) throw new Error(read.error);
	cookieCache = { preference, cookies: read.cookies, at: Date.now() };
	return read.cookies;
}

/** Clears the cached browser cookies (tests, or after signing in again). */
export function clearGeminiWebCookieCache(): void {
	cookieCache = undefined;
}

function cookieHeader(cookies: CookieMap): string {
	return Object.entries(cookies)
		.filter(([, value]) => value !== "")
		.map(([name, value]) => `${name}=${value}`)
		.join("; ");
}

function getNested(value: unknown, path: readonly number[]): unknown {
	let current: unknown = value;
	for (const part of path) {
		if (current === null || current === undefined || !Array.isArray(current)) return undefined;
		current = (current as unknown[])[part];
	}
	return current;
}

/** The text of the latest non-empty candidate in a StreamGenerate body (a length-prefixed JSON envelope). */
export function parseGeminiWebResponse(raw: string): { text: string; errorCode?: number } {
	const start = raw.indexOf("[");
	const end = raw.lastIndexOf("]");
	if (start === -1 || end <= start) throw new Error("Gemini response did not contain a JSON payload.");
	const parsed = JSON.parse(raw.slice(start, end + 1)) as unknown;
	if (!Array.isArray(parsed)) throw new Error("Gemini response was not a JSON array.");
	const errorCode = getNested(parsed, [0, 5, 2, 0, 1, 0]);
	let latest = "";
	let firstCandidate: unknown;
	for (const part of parsed) {
		const body = getNested(part, [2]);
		if (typeof body !== "string") continue;
		try {
			const inner = JSON.parse(body) as unknown;
			const candidates = getNested(inner, [4]);
			if (!Array.isArray(candidates) || candidates.length === 0) continue;
			const candidate = candidates[0];
			if (firstCandidate === undefined) firstCandidate = candidate;
			const text = extractCandidateText(candidate);
			if (text !== "") latest = text;
		} catch {
			// A frame that is not JSON is skipped.
		}
	}
	const text = latest !== "" ? latest : extractCandidateText(firstCandidate);
	return { text, ...(typeof errorCode === "number" && errorCode >= 0 ? { errorCode } : {}) };
}

function extractCandidateText(candidate: unknown): string {
	const raw = getNested(candidate, [1, 0]);
	let text = typeof raw === "string" ? raw : "";
	if (/^http:\/\/googleusercontent\.com\/card_content\/\d+/.test(text)) {
		const alt = getNested(candidate, [22, 0]);
		if (typeof alt === "string" && alt !== "") text = alt;
	}
	return text;
}

function buildFReq(prompt: string): string {
	return JSON.stringify([null, JSON.stringify([[prompt], null, null])]);
}

/** The same-origin target of a redirect `response`, or null when it is not one we can follow. */
function redirectTarget(response: Response, current: string, origin: string): string | null {
	if (response.status < 300 || response.status >= 400) return null;
	const location = response.headers.get("location");
	if (location === null) return null;
	const next = new URL(location, current);
	if (next.origin !== origin)
		throw new Error(`Refusing to send Google cookies across origins: ${origin} -> ${next.origin}`);
	return next.href;
}

async function fetchAppHtml(cookies: CookieMap, signal: AbortSignal): Promise<string> {
	let current = GEMINI_APP_URL;
	const origin = new URL(GEMINI_APP_URL).origin;
	for (let hop = 0; hop <= 10; hop++) {
		const response = await netFetch(current, {
			headers: { "user-agent": BROWSER_USER_AGENT, cookie: cookieHeader(cookies) },
			redirect: "manual",
			signal,
		});
		const next = redirectTarget(response, current, origin);
		if (next !== null) {
			current = next;
			continue;
		}
		if (!response.ok) throw new Error(`Gemini Web answered HTTP ${response.status} for the app page`);
		return await response.text();
	}
	throw new Error("Gemini Web redirected too many times");
}

/**
 * Asks Gemini Web `prompt` with the browser's cookies. `model` must be one of the Web model ids (default
 * gemini-3.1-pro). Answers the text or throws with a message naming what went wrong.
 */
export async function queryGeminiWeb(
	prompt: string,
	cookies: CookieMap,
	options: { model?: string; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
	const model = options.model ?? DEFAULT_GEMINI_WEB_MODEL;
	const modelHeader = MODEL_HEADERS[model];
	if (modelHeader === undefined) {
		throw new Error(
			`Gemini Web does not support model ${model}; use one of ${Object.keys(MODEL_HEADERS).join(", ")}`,
		);
	}
	const signal = withTimeout(options.timeoutMs ?? WEB_TIMEOUT_MS, options.signal);
	const html = await fetchAppHtml(cookies, signal);
	const match = html.match(/"SNlM0e":"(.*?)"/) ?? html.match(/"thykhd":"(.*?)"/);
	const at = match?.[1];
	if (at === undefined || at === "") {
		throw new Error(
			"Unable to authenticate with Gemini Web. Make sure you are signed into gemini.google.com in the selected browser profile.",
		);
	}
	const params = new URLSearchParams({ at, "f.req": buildFReq(prompt) });
	const response = await netFetch(GEMINI_STREAM_GENERATE_URL, {
		method: "POST",
		redirect: "error",
		headers: {
			"content-type": "application/x-www-form-urlencoded;charset=utf-8",
			origin: "https://gemini.google.com",
			referer: "https://gemini.google.com/",
			"x-same-domain": "1",
			"user-agent": BROWSER_USER_AGENT,
			cookie: cookieHeader(cookies),
			[MODEL_HEADER_NAME]: modelHeader,
		},
		body: params.toString(),
		signal,
	});
	const body = await response.text();
	if (!response.ok) throw new Error(`Gemini Web request failed: HTTP ${response.status}`);
	const parsed = parseGeminiWebResponse(body);
	if (parsed.text === "") throw new Error("Gemini Web returned an empty answer");
	return parsed.text;
}

/** The prompt for Gemini Web search: answer the query and cite the pages the answer uses as URLs. */
function webSearchPrompt(query: string, options: SearchOptions): string {
	const lines = [
		"Search the web and answer the query using current information. Cite your sources with their full URLs.",
	];
	if (options.recencyFilter) lines.push(`Prefer sources from the past ${options.recencyFilter}.`);
	const filters = domainFilters(options.domainFilter);
	if (filters.allowed.length > 0) lines.push(`Only use sources from: ${filters.allowed.join(", ")}.`);
	if (filters.blocked.length > 0) lines.push(`Do not use sources from: ${filters.blocked.join(", ")}.`);
	lines.push(`Prefer around ${options.numResults} distinct sources.`, "", query);
	return lines.join("\n");
}

/** Pulls the http(s) URLs out of a Gemini Web answer as search results (deduplicated, domain-filtered, ordered). */
export function resultsFromAnswer(answer: string, options: SearchOptions): SearchResponse["results"] {
	const filters = domainFilters(options.domainFilter);
	const results: SearchResponse["results"] = [];
	const seen = new Set<string>();
	for (const match of answer.matchAll(/https?:\/\/[^\s)\]>"'<]+/g)) {
		let parsed: URL;
		try {
			parsed = new URL(match[0].replace(/[.,;:!?]+$/, ""));
		} catch {
			continue;
		}
		parsed.hash = "";
		const url = parsed.href;
		if (seen.has(url) || !matchesDomainFilters(url, filters)) continue;
		seen.add(url);
		results.push({ title: parsed.hostname.toLowerCase(), url, snippet: "" });
		if (results.length >= options.numResults) break;
	}
	return results;
}

/** Searches with Gemini Web (browser cookies): the answer is Gemini's text, results are the URLs it cited. */
export async function searchGeminiWeb(
	query: string,
	options: SearchOptions,
	browserCookies: string,
): Promise<SearchResponse> {
	const cookies = await geminiWebCookies(browserCookies);
	const answer = await queryGeminiWeb(webSearchPrompt(query, options), cookies, {
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
	return { answer, results: resultsFromAnswer(answer, options) };
}
