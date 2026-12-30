// Reading a URL for the agent: GitHub repositories, files, issues and pull requests; YouTube transcripts or Gemini
// video answers; PDFs; images; and the general web: fetch with the SSRF guard, then HTML to readable Markdown
// (Readability, with a plain-text fallback) or the exact textual body in `raw` mode. Adapted from pi-web-access
// (`extract.ts`, MIT, (c) Nico Bailon), written with static imports (a Pi Roam facet cannot `import()`).

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom/worker";
import TurndownService from "turndown";
import {
	extractFramesFromFile,
	extractYouTubeFrames,
	formatTimestamp,
	planFrames,
	probeDuration,
	youTubeStreamInfo,
} from "./frames.ts";
import { DEFAULT_GEMINI_MODEL, geminiAnswerText, geminiGenerate, uploadGeminiFile } from "./gemini-api.ts";
import { fetchGitHub } from "./github.ts";
import { pdfToText } from "./pdf.ts";
import { BROWSER_USER_AGENT, errorMessage, withTimeout } from "./provider-kit.ts";
import { fetchRemoteUrl } from "./ssrf.ts";
import { fetchYouTube, youTubeVideoId } from "./youtube.ts";

/** How `fetchPage` reads a URL: readable Markdown, or the exact textual body. */
export type FetchMode = "readable" | "raw";

/** An image fetched directly: its base64 bytes, type and (when read from the bytes) its size. */
export type FetchedImage = { data: string; mimeType: string; width?: number; height?: number };

/** What `fetchPage` answers for one URL: its text (or image), or why it could not be read. */
export type FetchedPage = {
	url: string;
	title: string;
	content: string;
	mimeType?: string;
	status?: number;
	error?: string;
	image?: FetchedImage;
	/** Several frames from one URL (timestamp/frames). */
	images?: FetchedImage[];
};

/** Options of one fetch. */
export type FetchOptions = {
	mode?: FetchMode;
	signal?: AbortSignal;
	/** Replace DNS resolution (tests). */
	lookup?: (hostname: string) => Promise<{ address: string; family: number }[]>;
	/** A question about a video (Gemini video analysis with a Gemini API key). */
	prompt?: string;
	/** The Gemini model for `prompt`, when the call names one. */
	model?: string;
	/** Gemini API key, resolved on the server; never logged. */
	geminiKey?: string;
	/** Whether Google ADC credentials exist for Gemini calls without an API key. */
	geminiAdc?: boolean;
	/** Whether a Cloudflare AI Gateway token can authenticate Gemini calls. */
	geminiGateway?: boolean;
	/** Browser-cookie preference for Gemini Web (YouTube prompts when no Gemini API key/ADC/gateway). */
	browserCookies?: string;
	/** GitHub API token, resolved on the server; never logged. */
	githubToken?: string;
	/** Whether local file paths may be read (only for sessions whose agents hold Work on This device). */
	allowLocal?: boolean;
	/** Extract frame(s) at this time or range ("23:41", "1:23:45", "23:41-25:00"); YouTube or a local video. */
	timestamp?: string;
	/** Number of frames (1–12) to extract: with a range spread across it, with a timestamp 5 s apart, alone across the video. */
	frames?: number;
};

/** Time one page fetch may take. */
export const FETCH_TIMEOUT_MS = 30_000;
/** Largest response body read, in bytes. */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
/** Largest PDF read, in bytes. */
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
/** Longest text kept for one page, in characters; the rest is cut with a notice. */
export const MAX_PAGE_CHARS = 400_000;

const MIN_USEFUL_CONTENT = 200;
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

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
	if (mime === "image/svg+xml") return true;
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

/** Reads the pixel size from a PNG, GIF, JPEG or WebP header; undefined when the bytes do not say. */
export function imageDimensions(buffer: Uint8Array, mimeType: string): { width: number; height: number } | undefined {
	const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
	const uint16 = (at: number) => (buffer.length >= at + 2 ? view.getUint16(at, false) : 0);
	const uint32 = (at: number) => (buffer.length >= at + 4 ? view.getUint32(at, false) : 0);
	if (mimeType === "image/png" && uint32(0) === 0x89504e47 && buffer.length >= 24) {
		return { width: uint32(16), height: uint32(20) };
	}
	if (mimeType === "image/gif" && buffer.length >= 10) {
		return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
	}
	if (mimeType === "image/webp" && buffer.length >= 30) {
		const chunk = String.fromCharCode(...buffer.slice(12, 16));
		if (chunk === "VP8X") {
			return {
				width: 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16)),
				height: 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16)),
			};
		}
		if (chunk === "VP8 " && buffer.length >= 30) {
			return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
		}
		if (chunk === "VP8L" && buffer.length >= 25) {
			const bits = view.getUint32(21, true);
			return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
		}
	}
	if (mimeType === "image/jpeg" && buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
		let at = 2;
		while (at + 9 < buffer.length) {
			if (buffer[at] !== 0xff) {
				at++;
				continue;
			}
			const marker = buffer[at + 1]!;
			const length = uint16(at + 2);
			const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
			if (isSof) return { width: uint16(at + 7), height: uint16(at + 5) };
			if (length < 2) break;
			at += 2 + length;
		}
	}
	return undefined;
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

/** A hosted reader's Markdown result (GitHub, YouTube) as a fetched page, or its error. */
function hostedMarkdown(url: string, result: { title: string; content: string; error?: string }): FetchedPage {
	if (result.error !== undefined) return { url, title: "", content: "", error: result.error };
	return { url, title: result.title, content: cut(result.content, MAX_PAGE_CHARS), mimeType: "text/markdown" };
}

/** The frame plan for a fetch's `timestamp`/`frames`, with an optional known duration. */
function framePlan(options: FetchOptions, duration?: number | null) {
	return planFrames({
		...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
		...(options.frames === undefined ? {} : { frames: options.frames }),
		...(duration === undefined ? {} : { duration }),
	});
}

/** A page of extracted frames: the JPEG bytes as image blocks and a description naming their times. */
function framePage(
	url: string,
	frames: ReadonlyArray<{ data: string; mimeType: string; timestamp: number }>,
	title: string,
): FetchedPage {
	const times = frames.map((frame) => formatTimestamp(frame.timestamp)).join(", ");
	return {
		url,
		title,
		content: `Extracted ${frames.length} frame(s) from ${url} at ${times}. Each frame is attached as an image block; this text is their description.`,
		mimeType: "image/jpeg",
		images: frames.map((frame) => ({ data: frame.data, mimeType: frame.mimeType })),
	};
}

const LOCAL_IMAGE_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};
const LOCAL_VIDEO_TYPES: Record<string, string> = {
	".mp4": "video/mp4",
	".m4v": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".mkv": "video/x-matroska",
	".avi": "video/x-msvideo",
};
const LOCAL_TEXT_TYPES: Record<string, string> = {
	".txt": "text/plain",
	".md": "text/markdown",
	".markdown": "text/markdown",
	".json": "application/json",
	".csv": "text/csv",
	".xml": "application/xml",
	".html": "text/html",
	".htm": "text/html",
	".js": "text/javascript",
	".ts": "text/plain",
	".py": "text/plain",
	".yaml": "text/yaml",
	".yml": "text/yaml",
	".log": "text/plain",
};
const MAX_LOCAL_VIDEO_BYTES = 100 * 1024 * 1024;

/** Whether `input` names a local file path (`/…`, `~/…` or `file://…`) rather than a URL. */
export function isLocalPath(input: string): boolean {
	return input.startsWith("/") || input.startsWith("~/") || input.startsWith("file://");
}

/** The filesystem path of a local path input, or null when it cannot be read as one. */
export function localFilePath(input: string): string | null {
	try {
		if (input.startsWith("file://")) return fileURLToPath(input);
		if (input.startsWith("~/")) return resolvePath(homedir(), input.slice(2));
		if (input.startsWith("/")) return resolvePath(input);
		return null;
	} catch {
		return null;
	}
}

/** Reads a local file: images, text, PDFs, and videos (with a prompt and Gemini credentials). */
async function localPage(
	input: string,
	mode: FetchMode,
	signal: AbortSignal,
	options: FetchOptions,
): Promise<FetchedPage> {
	if (options.allowLocal !== true) {
		return {
			url: input,
			title: "",
			content: "",
			error: "Local file paths are read only where the session's agents hold Work on This device; use an http(s) URL instead",
		};
	}
	const path = localFilePath(input);
	if (path === null) return { url: input, title: "", content: "", error: "Invalid local file path" };
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(path);
	} catch {
		return { url: input, title: "", content: "", error: `Local file not found: ${path}` };
	}
	if (!info.isFile()) return { url: input, title: "", content: "", error: `Not a file: ${path}` };
	const ext = extname(path).toLowerCase();
	const name = path.split("/").pop() ?? path;
	const fail = (error: string): FetchedPage => ({ url: input, title: name, content: "", error });

	const imageMime = LOCAL_IMAGE_TYPES[ext];
	if (imageMime !== undefined) {
		if (mode === "raw") return fail(`Unsupported content type in raw mode: ${imageMime}`);
		if (info.size > MAX_RESPONSE_BYTES) return fail("Response too large (over 5 MB)");
		const buffer = new Uint8Array(await readFile(path));
		const dimensions = imageDimensions(buffer, imageMime);
		const sizeKb = Math.max(1, Math.round(buffer.byteLength / 1024));
		const shape = dimensions === undefined ? "" : ` ${dimensions.width}×${dimensions.height},`;
		return {
			url: input,
			title: name,
			content: `Image (${imageMime}${shape} ${sizeKb} KB). The image is attached to this answer; this text is its description.`,
			mimeType: imageMime,
			image: { data: Buffer.from(buffer).toString("base64"), mimeType: imageMime, ...(dimensions ?? {}) },
		};
	}

	if (ext === ".pdf") {
		if (mode === "raw") return fail('PDF needs mode "readable"');
		if (info.size > MAX_PDF_BYTES) return fail("PDF exceeds 20 MB");
		try {
			const pdf = await pdfToText(new Uint8Array(await readFile(path)));
			if (pdf.text.trim() === "") return fail("PDF has no extractable text");
			const title = pdf.title ?? name;
			return {
				url: input,
				title,
				content: cut(`# ${title}\n\nSource: ${input}\nPages: ${pdf.pages}\n\n${pdf.text}`, MAX_PAGE_CHARS),
				mimeType: "application/pdf",
			};
		} catch (err) {
			return fail(`PDF extraction failed: ${errorMessage(err)}`);
		}
	}

	const videoMime = LOCAL_VIDEO_TYPES[ext];
	if (videoMime !== undefined) {
		if (options.timestamp !== undefined || options.frames !== undefined) {
			const probed = probeDuration(path);
			if ("error" in probed && /not installed/.test(probed.error)) {
				return fail(probed.error);
			}
			const duration = "duration" in probed && probed.duration !== null ? probed.duration : undefined;
			const plan = framePlan(options, duration);
			if ("error" in plan) return fail(plan.error);
			const extracted = extractFramesFromFile(path, plan.times);
			if ("error" in extracted) return fail(extracted.error);
			return framePage(input, extracted.frames, `Video frames: ${name}`);
		}
		const prompt = options.prompt?.trim() ?? "";
		if (prompt === "") {
			return fail(
				"Local video analysis needs `prompt` (and a Gemini API key in Settings or Google ADC credentials)",
			);
		}
		if (options.geminiKey === undefined && options.geminiAdc !== true && options.geminiGateway !== true) {
			return fail(
				"Local video analysis needs a Gemini API key in Settings → Web Search (or Google ADC credentials)",
			);
		}
		if (info.size > MAX_LOCAL_VIDEO_BYTES) return fail("Local video exceeds 100 MB");
		try {
			const data = new Uint8Array(await readFile(path));
			const uploaded = await uploadGeminiFile(
				{
					...(options.geminiKey === undefined ? {} : { apiKey: options.geminiKey }),
					data,
					mimeType: videoMime,
					displayName: name,
				},
				{ signal },
			);
			const result = await geminiGenerate({
				...(options.geminiKey === undefined ? {} : { apiKey: options.geminiKey }),
				model: options.model ?? DEFAULT_GEMINI_MODEL,
				body: {
					contents: [
						{
							role: "user",
							parts: [{ fileData: { fileUri: uploaded.uri, mimeType: videoMime } }, { text: prompt }],
						},
					],
				},
				signal,
				timeoutMs: 180_000,
			});
			const text = geminiAnswerText(result);
			if (text === "") return fail("Gemini returned no text about the video");
			return {
				url: input,
				title: `Video analysis: ${name}`,
				content: cut(text, MAX_PAGE_CHARS),
				mimeType: "text/markdown",
			};
		} catch (err) {
			if (options.signal?.aborted) throw err;
			return fail(`Video analysis failed: ${errorMessage(err)}`);
		}
	}

	const textMime = LOCAL_TEXT_TYPES[ext];
	if (textMime !== undefined) {
		if (info.size > MAX_RESPONSE_BYTES) return fail("Response too large (over 5 MB)");
		const text = (await readFile(path, "utf-8")).replace(/^\uFEFF/, "");
		if (textMime === "text/html" && mode !== "raw") {
			const page = readableFromHtml(text, input);
			return {
				url: input,
				title: page.title || name,
				content: cut(page.content, MAX_PAGE_CHARS),
				mimeType: textMime,
			};
		}
		return { url: input, title: name, content: cut(text, MAX_PAGE_CHARS), mimeType: textMime };
	}

	return fail(`Unsupported local file type: ${ext || "no extension"}`);
}

/**
 * Fetches and extracts one URL. Errors come back in the answer (`error`), never thrown, so a batch can report each
 * URL on its own; cancellation still throws the caller's abort.
 */
export async function fetchPage(url: string, options: FetchOptions = {}): Promise<FetchedPage> {
	const mode = options.mode ?? "readable";
	const signal = withTimeout(FETCH_TIMEOUT_MS, options.signal);
	try {
		if (isLocalPath(url)) return await localPage(url, mode, signal, options);
		let target: URL;
		try {
			target = new URL(url);
		} catch {
			return { url, title: "", content: "", error: `Invalid URL: ${url.slice(0, 200)}` };
		}
		if (target.protocol !== "http:" && target.protocol !== "https:") {
			return { url, title: "", content: "", error: "Only HTTP and HTTPS URLs can be fetched" };
		}

		// Hosted readers first: GitHub and YouTube URLs are answered from their APIs or captions, not their HTML.
		if (mode !== "raw") {
			const github = await fetchGitHub(url, {
				...(options.githubToken === undefined ? {} : { token: options.githubToken }),
				signal,
			});
			if (github !== null) return hostedMarkdown(url, github);
			const videoId = youTubeVideoId(url);
			if (videoId !== null && (options.timestamp !== undefined || options.frames !== undefined)) {
				const info = youTubeStreamInfo(videoId);
				if ("error" in info) return { url, title: "", content: "", error: info.error };
				const plan = framePlan(options, info.duration);
				if ("error" in plan) return { url, title: "", content: "", error: plan.error };
				const extracted = extractYouTubeFrames(videoId, plan.times, info);
				if ("error" in extracted) return { url, title: "", content: "", error: extracted.error };
				return framePage(url, extracted.frames, "YouTube video frames");
			}
			if (videoId !== null) {
				const video = await fetchYouTube(url, { ...options, signal });
				if (video !== null) return hostedMarkdown(url, video);
			}
		}

		const response = await fetchRemoteUrl(
			url,
			{
				method: "GET",
				headers: {
					"User-Agent": BROWSER_USER_AGENT,
					Accept:
						"text/html,application/xhtml+xml,application/xml;q=0.9,text/markdown;q=0.9,text/plain;q=0.8,image/*;q=0.7,*/*;q=0.5",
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

		const refuse = async (error: string): Promise<FetchedPage> => {
			await response.body?.cancel().catch(() => undefined);
			return { url, title: "", content: "", mimeType, status: response.status, error };
		};
		const isPdf =
			mimeType === "application/pdf" ||
			(mimeType === "" && new URL(finalUrl).pathname.toLowerCase().endsWith(".pdf"));
		if (isPdf) {
			if (mode === "raw") return refuse('PDF needs mode "readable"');
			const buffer = await readLimited(response, MAX_PDF_BYTES);
			try {
				const pdf = await pdfToText(buffer);
				if (pdf.text.trim() === "") {
					return {
						url,
						title: "",
						content: "",
						mimeType,
						status: response.status,
						error: "PDF has no extractable text",
					};
				}
				const title = pdf.title ?? titleFromUrl(finalUrl);
				return {
					url,
					title,
					content: cut(`# ${title}\n\nSource: ${url}\nPages: ${pdf.pages}\n\n${pdf.text}`, MAX_PAGE_CHARS),
					mimeType,
					status: response.status,
				};
			} catch (err) {
				return {
					url,
					title: "",
					content: "",
					mimeType,
					status: response.status,
					error: `PDF extraction failed: ${errorMessage(err)}`,
				};
			}
		}

		if (IMAGE_TYPES.has(mimeType)) {
			if (mode === "raw") return refuse(`Unsupported content type in raw mode: ${mimeType}`);
			const buffer = await readLimited(response, MAX_RESPONSE_BYTES);
			const dimensions = imageDimensions(buffer, mimeType);
			const sizeKb = Math.max(1, Math.round(buffer.byteLength / 1024));
			const shape = dimensions === undefined ? "" : ` ${dimensions.width}×${dimensions.height},`;
			return {
				url,
				title: titleFromUrl(finalUrl),
				content: `Image (${mimeType}${shape} ${sizeKb} KB). The image is attached to this answer; this text is its description.`,
				mimeType,
				status: response.status,
				image: {
					data: Buffer.from(buffer).toString("base64"),
					mimeType,
					...(dimensions ?? {}),
				},
			};
		}

		const textual = isTextual(mimeType) || mimeType === "";
		if (!textual) return refuse(`Unsupported content type: ${mimeType}`);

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
