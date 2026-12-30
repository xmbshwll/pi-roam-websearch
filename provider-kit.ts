import { netFetch } from "./net.ts";

// Shared pieces of the search providers: result shapes, domain filters, recency cutoffs, a small fetch wrapper that
// redacts credentials from errors, and a concurrency limiter. Adapted from pi-web-access (MIT, (c) Nico Bailon).

/** A result count after clamping: whole numbers from 1 to 20, 5 when absent. */
export function normalizeResultCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 5;
	return Math.max(1, Math.min(Math.floor(value), 20));
}

/** One search result as every provider maps to it. */
export type SearchResult = { title: string; url: string; snippet: string };

/** What a provider's search answers: results, and optionally a model-written answer or summary. */
export type SearchResponse = { answer?: string; results: SearchResult[] };

/** How recent results must be. */
export type RecencyFilter = "day" | "week" | "month" | "year";

/** What every provider's search takes. */
export type SearchOptions = {
	numResults: number;
	recencyFilter?: RecencyFilter;
	domainFilter?: readonly string[];
	signal?: AbortSignal;
};

/** Milliseconds one provider request may take. */
export const SEARCH_TIMEOUT_MS = 30_000;

/** A browser-like User-Agent: several sites (DuckDuckGo's HTML page among them) bot-check anything else. */
export const BROWSER_USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** Normalized included and excluded domains from a `domainFilter` (`-example.com` excludes). */
export type DomainFilters = { allowed: string[]; blocked: string[] };

/** Normalizes one domain filter entry: a bare hostname, lower-case, without scheme, path, port or leading dots. */
export function normalizeDomain(value: string): string | null {
	let input = value.trim().toLowerCase();
	if (!input) return null;
	if (input.startsWith("-")) input = input.slice(1).trim();
	if (!input) return null;
	try {
		const parsed = input.includes("://") ? new URL(input) : new URL(`https://${input}`);
		input = parsed.hostname;
	} catch {
		input = input.split("/")[0]?.split(":")[0] ?? "";
	}
	input = input.replace(/^\.+|\.+$/g, "");
	return /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i.test(input) ? input : null;
}

/** Splits a `domainFilter` into included and excluded domains, normalized and deduplicated. */
export function domainFilters(domainFilter: readonly string[] | undefined): DomainFilters {
	const filters: DomainFilters = { allowed: [], blocked: [] };
	for (const raw of domainFilter ?? []) {
		const domain = normalizeDomain(raw);
		if (!domain) continue;
		const target = raw.trim().startsWith("-") ? filters.blocked : filters.allowed;
		if (!target.includes(domain)) target.push(domain);
	}
	return filters;
}

function hostMatches(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

/** Whether `url` passes the domain filters (empty filters pass everything; unparseable URLs fail). */
export function matchesDomainFilters(url: string, filters: DomainFilters): boolean {
	if (filters.allowed.length === 0 && filters.blocked.length === 0) return true;
	let hostname: string;
	try {
		hostname = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	if (filters.allowed.length > 0 && !filters.allowed.some((domain) => hostMatches(hostname, domain))) return false;
	return !filters.blocked.some((domain) => hostMatches(hostname, domain));
}

/** Appends `site:` and `-site:` terms for the filters to a keyword query. */
export function withSiteTerms(query: string, filters: DomainFilters): string {
	const parts = [query];
	if (filters.allowed.length === 1) {
		parts.push(`site:${filters.allowed[0]}`);
	} else if (filters.allowed.length > 1) {
		parts.push(filters.allowed.map((domain) => `site:${domain}`).join(" OR "));
	}
	for (const domain of filters.blocked) parts.push(`-site:${domain}`);
	return parts.join(" ");
}

const HTML_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&apos;": "'",
	"&#39;": "'",
	"&nbsp;": " ",
	"&mdash;": "—",
	"&ndash;": "–",
	"&hellip;": "…",
	"&rsquo;": "’",
	"&lsquo;": "‘",
	"&rdquo;": "”",
	"&ldquo;": "“",
	"&middot;": "·",
	"&bull;": "•",
	"&deg;": "°",
};

/** Strips tags (some providers mark matched terms with `<strong>`) and decodes common entities. */
export function stripHtml(value: string): string {
	return value
		.replace(/<[^>]*>/g, "")
		.replace(/&(?:#(x?)([0-9a-f]+)|[a-z]+);/gi, (entity, hex: string | undefined, digits: string | undefined) => {
			if (!digits) return HTML_ENTITIES[entity.toLowerCase()] ?? entity;
			const code = Number.parseInt(digits, hex ? 16 : 10);
			return code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : entity;
		})
		.replace(/\s+/g, " ")
		.trim();
}

/** Clamps a provider's text field to one line and a bounded length. */
export function clip(value: unknown, max = 600): string {
	return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/** A trimmed http(s) URL, or blank when the value is not one. */
export function httpUrl(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	return /^https?:\/\//i.test(trimmed) ? trimmed : "";
}

/** Maps provider entries to results, keeping unique http(s) URLs the domain filters admit, up to `numResults`. */
export function mapResultEntries(
	entries: readonly unknown[],
	options: SearchOptions,
	pick: (entry: Record<string, unknown>) => { title?: unknown; url?: unknown; snippet?: unknown },
): SearchResult[] {
	const filters = domainFilters(options.domainFilter);
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const raw of entries) {
		if (!isRecord(raw)) continue;
		const item = pick(raw);
		const url = httpUrl(item.url);
		if (url === "" || seen.has(url) || !matchesDomainFilters(url, filters)) continue;
		seen.add(url);
		results.push({ title: clip(item.title, 300) || url, url, snippet: clip(item.snippet, 800) });
		if (results.length >= options.numResults) break;
	}
	return results;
}

/** Days back a recency filter reaches. */
const RECENCY_DAYS: Record<RecencyFilter, number> = { day: 1, week: 7, month: 30, year: 365 };
const RECENCY_PHRASES: Record<RecencyFilter, string> = {
	day: "the past 24 hours",
	week: "the past week",
	month: "the past month",
	year: "the past year",
};

/** How a recency filter reads in a model instruction. */
export function recencyPhrase(filter: RecencyFilter): string {
	return RECENCY_PHRASES[filter];
}

/** The oldest publication time (ms since the epoch) a recency filter admits. */
export function recencyCutoff(filter: RecencyFilter, now = Date.now()): number {
	return now - RECENCY_DAYS[filter] * 86_400_000;
}

/** Removes a credential from a message before it reaches a model, a transcript or a log. */
export function redact(text: string, secret: string | undefined): string {
	if (!secret || secret.length < 4) return text;
	return text.split(secret).join("[redacted]");
}

/** `signal` combined with a deadline of `timeoutMs`: whichever ends first aborts the request. */
export function withTimeout(timeoutMs: number, signal?: AbortSignal): AbortSignal {
	const deadline = AbortSignal.timeout(timeoutMs);
	return signal === undefined ? deadline : AbortSignal.any([deadline, signal]);
}

/** What `fetchJson` answers: the parsed JSON and the HTTP status. */
export type JsonAnswer = { status: number; data: unknown };

/**
 * Fetches JSON and answers it, prefixing every failure with `label` (e.g. "Brave Search"). Non-2xx answers read a
 * short body into the error; `secret` is redacted from every message this throws. A timeout says `label timed out`.
 */
export async function fetchJson(
	url: string | URL,
	init: RequestInit,
	options: { label: string; timeoutMs?: number; signal?: AbortSignal; secret?: string },
): Promise<JsonAnswer> {
	const { label, timeoutMs = SEARCH_TIMEOUT_MS, signal, secret } = options;
	let response: Response;
	try {
		response = await netFetch(url, {
			...init,
			signal: withTimeout(timeoutMs, signal),
		});
	} catch (err) {
		throw new Error(redact(`${label} request failed: ${errorMessage(err)}`, secret));
	}
	if (!response.ok) {
		let body = "";
		try {
			body = (await response.text()).slice(0, 300);
		} catch {
			// The status still says what happened.
		}
		throw new Error(redact(`${label} error ${response.status}: ${body.trim() || response.statusText}`, secret));
	}
	try {
		return { status: response.status, data: (await response.json()) as unknown };
	} catch (err) {
		throw new Error(redact(`${label} returned invalid JSON: ${errorMessage(err)}`, secret));
	}
}

/** The message of an unknown thrown value. */
export function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Whether an abort ended the call (`name === "AbortError"`, a timeout, or the caller's signal). */
export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true;
	if (!(err instanceof Error)) return false;
	return err.name === "AbortError" || err.name === "TimeoutError" || /abort|timed out/i.test(err.message);
}

/** Maps `items` with at most `limit` calls of `fn` in flight, keeping their order. */
export async function mapLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	const worker = async () => {
		for (;;) {
			const index = next++;
			if (index >= items.length) return;
			results[index] = await fn(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
	return results;
}

/** Formats results as the plain-text answer some providers return: snippet then source line per result. */
export function resultsAsAnswer(results: readonly SearchResult[]): string {
	return results
		.map((result) =>
			result.snippet
				? `${result.snippet}\nSource: ${result.title} (${result.url})`
				: `Source: ${result.title} (${result.url})`,
		)
		.join("\n\n");
}

/** Whether `value` is a plain JSON object (not null, not an array). */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
