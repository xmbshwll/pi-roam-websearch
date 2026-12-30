// Reading a web page for the agent: fetch with the SSRF guard, then HTML to readable Markdown (Readability, with a
// plain-text fallback), and textual bodies as they are in `raw` mode. Adapted from pi-web-access (`extract.ts`, MIT,
// (c) Nico Bailon), cut down to the generic web paths and written with static imports (a Pi Roam facet cannot `import()`).

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom/worker";
import TurndownService from "turndown";
import { BROWSER_USER_AGENT, errorMessage, withTimeout } from "./provider-kit.ts";
import { fetchRemoteUrl } from "./ssrf.ts";

/** How `fetchPage` reads a URL: readable Markdown, or the exact textual body. */
export type FetchMode = "readable" | "raw";

/** What `fetchPage` answers for one URL: its text, or why it could not be read. */
export type FetchedPage = {
	url: string;
	title: string;
	content: string;
	mimeType?: string;
	status?: number;
	error?: string;
};

/** Options of one fetch. */
export type FetchOptions = {
	mode?: FetchMode;
	signal?: AbortSignal;
	/** Replace DNS resolution (tests). */
	lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
};

/** Time one page fetch may take. */
export const FETCH_TIMEOUT_MS = 30_000;
/** Largest response body read, in bytes. */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Longest text kept for one page, in characters; the rest is cut with a notice. */
export const MAX_PAGE_CHARS = 400_000;

const MIN_USEFUL_CONTENT = 200;

let turndown: TurndownService | undefined;
function markdowner(): TurndownService {
	turndown ??= new TurndownService({
		headingStyle: "atx",
		hr: "---",
		bulletListMarker: "-",
		codeBlockStyle: "fenced",
	});
	return turndown;
}

/** Whether `mime` is a text type we hand back as written (or nearly). */
function isTextual(mime: string): boolean {
	if (mime.startsWith("text/")) return true;
	if (mime === "application/json" || mime.endsWith("+json")) return true;
	if (mime === "application/xml" || mime.endsWith("+xml")) return true;
	return mime === "application/x-yaml" || mime === "application/yaml" || mime === "application/javascript";
}

/** Charset from a Content-Type header, if it names one. */
function charsetOf(contentType: string): string {
	const match = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType);
	return match?.[1] ?? "utf-8";
}

function decode(buffer: Uint8Array, charset: string): string {
	try {
		return new TextDecoder(charset, { fatal: false }).decode(buffer);
	} catch {
		return new TextDecoder("utf-8", { fatal: false }).decode(buffer);
	}
}

/** Reads the response body up to `limitBytes`; past it the request is cancelled and the fetch fails. */
async function readLimited(response: Response, limitBytes: number): Promise<Uint8Array> {
	const declared = Number.parseInt(response.headers.get("content-length") ?? "", 10);
	if (Number.isFinite(declared) && declared > limitBytes) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(
			`Response too large (${Math.round(declared / 1024 / 1024)} MB; limit ${Math.round(limitBytes / 1024 / 1024)} MB)`,
		);
	}
	if (!response.body) return new Uint8Array(await response.arrayBuffer());
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > limitBytes) {
			await reader.cancel().catch(() => undefined);
			throw new Error(`Response too large (over ${Math.round(limitBytes / 1024 / 1024)} MB)`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function titleFromUrl(url: string): string {
	try {
		const parsed = new URL(url);
		const last = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() ?? "");
		return last || parsed.hostname;
	} catch {
		return url;
	}
}

function textTitle(text: string, url: string): string {
	const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
	if (heading) return heading.slice(0, 200);
	return titleFromUrl(url);
}

/** Extracts readable Markdown from HTML: Readability + Turndown, with a visible-text fallback when that finds little. */
export function readableFromHtml(html: string, url: string): { title: string; content: string } {
	const { document } = parseHTML(html);
	const doc = document as unknown as Document;
	const documentTitle = doc.title?.trim() ?? "";
	let articleMarkdown = "";
	let articleTitle = "";
	try {
		const article = new Readability(doc).parse();
		if (article?.content && typeof article.content === "string") {
			articleTitle = article.title?.trim() ?? "";
			articleMarkdown = markdowner().turndown(article.content).trim();
		}
	} catch {
		// Readability throws on some unusual documents; the fallback below still reads the page.
	}
	let fallback = "";
	try {
		const { document: fresh } = parseHTML(html);
		const clean = fresh as unknown as Document;
		for (const node of clean.querySelectorAll(
			"script, style, noscript, template, svg, canvas, iframe, nav, footer, header, aside, form",
		)) {
			node.remove();
		}
		const blocks = (clean.body?.innerHTML ?? "")
			.replace(/<(?:br|\/(?:p|div|li|h[1-6]|tr|section|article|blockquote|pre))[^>]*>/gi, "\n")
			.replace(/<[^>]*>/g, " ");
		const { document: decoded } = parseHTML(`<body>${blocks}</body>`);
		fallback = (decoded.body?.textContent ?? "")
			.split("\n")
			.map((line) => line.replace(/[ \t\f\v]+/g, " ").trim())
			.filter((line) => line.length > 0)
			.join("\n");
	} catch {
		// No fallback available.
	}
	const useArticle = articleMarkdown.length >= MIN_USEFUL_CONTENT;
	const content = useArticle || articleMarkdown.length >= fallback.length ? articleMarkdown : fallback;
	const title = (useArticle ? articleTitle : "") || documentTitle || titleFromUrl(url);
	return { title, content };
}

/**
 * Fetches and extracts one URL. Errors come back in the answer (`error`), never thrown, so a batch can report each
 * URL on its own; cancellation still throws the caller's abort.
 */
export async function fetchPage(url: string, options: FetchOptions = {}): Promise<FetchedPage> {
	const mode = options.mode ?? "readable";
	const signal = withTimeout(FETCH_TIMEOUT_MS, options.signal);
	try {
		const response = await fetchRemoteUrl(
			url,
			{
				method: "GET",
				headers: {
					"User-Agent": BROWSER_USER_AGENT,
					Accept:
						"text/html,application/xhtml+xml,application/xml;q=0.9,text/markdown;q=0.9,text/plain;q=0.8,*/*;q=0.5",
					"Accept-Language": "en-US,en;q=0.9",
				},
			},
			{ signal, ...(options.lookup === undefined ? {} : { lookup: options.lookup }) },
		);
		const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
		const mimeType = contentType.split(";", 1)[0]?.trim() ?? "";
		const finalUrl = response.url || url;
		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);
			return {
				url,
				title: "",
				content: "",
				mimeType,
				status: response.status,
				error: `HTTP ${response.status}${response.statusText ? `: ${response.statusText}` : ""}`,
			};
		}

		if (mimeType === "application/pdf") {
			await response.body?.cancel().catch(() => undefined);
			return {
				url,
				title: "",
				content: "",
				mimeType,
				status: response.status,
				error: "PDF reading is not supported yet; only HTML and textual pages can be fetched",
			};
		}

		const textual = isTextual(mimeType) || mimeType === "";
		if (!textual) {
			await response.body?.cancel().catch(() => undefined);
			return {
				url,
				title: "",
				content: "",
				mimeType,
				status: response.status,
				error: `Unsupported content type: ${mimeType}`,
			};
		}

		const buffer = await readLimited(response, MAX_RESPONSE_BYTES);
		// A NUL byte means binary, whatever the header claimed.
		if (buffer.includes(0)) {
			return {
				url,
				title: "",
				content: "",
				mimeType,
				status: response.status,
				error: `Unsupported binary content (${mimeType || "unknown type"})`,
			};
		}
		const text = decode(buffer, charsetOf(contentType)).replace(/^\uFEFF/, "");
		const isHtml = mimeType === "text/html" || mimeType === "application/xhtml+xml";
		if (mode === "raw" || !isHtml) {
			return {
				url,
				title: isHtml ? "" : textTitle(text, finalUrl),
				content: cut(text, MAX_PAGE_CHARS),
				mimeType,
				status: response.status,
			};
		}
		const page = readableFromHtml(text, finalUrl);
		return {
			url,
			title: page.title,
			content: cut(page.content, MAX_PAGE_CHARS),
			mimeType,
			status: response.status,
		};
	} catch (err) {
		if (options.signal?.aborted) throw options.signal.reason instanceof Error ? options.signal.reason : err;
		return { url, title: "", content: "", error: errorMessage(err) };
	}
}

/** Cuts `text` to `max` characters, saying so, so a huge page cannot swamp the caller. */
function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n\n[Content cut at ${max.toLocaleString("en-US")} characters; ${(text.length - max).toLocaleString("en-US")} more not shown]`;
}
