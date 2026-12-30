// Reading YouTube videos: captions as a timestamped transcript without any key (the watch page's caption tracks), or
// an answer about the video from Gemini's API with a Gemini API key and a prompt. Shaped after pi-web-access's
// youtube-extract.ts (MIT, (c) Nico Bailon); this version needs no yt-dlp or ffmpeg.

import { DEFAULT_GEMINI_MODEL, geminiAnswerText, geminiGenerate } from "./gemini-api.ts";
import { geminiWebCookies, queryGeminiWeb } from "./gemini-web.ts";
import { netFetch } from "./net.ts";
import { BROWSER_USER_AGENT, errorMessage, withTimeout } from "./provider-kit.ts";

/** What a YouTube fetch takes: a prompt for Gemini video understanding (needs a Gemini API key), and its model. */
export type YouTubeOptions = {
	prompt?: string;
	model?: string;
	geminiKey?: string;
	/** Use Google ADC credentials when no Gemini API key is given. */
	geminiAdc?: boolean;
	/** Whether a Cloudflare AI Gateway token can authenticate Gemini calls. */
	geminiGateway?: boolean;
	/** Browser-cookie preference for Gemini Web fallback when no Gemini API key, ADC or gateway is available. */
	browserCookies?: string;
	signal?: AbortSignal;
};

/** A YouTube fetch's answer: title and Markdown content, or why it failed. */
export type YouTubeResult = { title: string; content: string; error?: string };

const YOUTUBE_REGEX =
	/(?:(?:www\.|m\.)?youtube\.com\/(?:watch\?.*v=|shorts\/|live\/|embed\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;
const PAGE_TIMEOUT_MS = 30_000;
const YOUTUBE_HEADERS = { "User-Agent": BROWSER_USER_AGENT, "Accept-Language": "en-US,en;q=0.9" };

/** The video id of a YouTube URL (`watch?v=`, `shorts/`, `live/`, `embed/`, `youtu.be/`), else null. */
export function youTubeVideoId(url: string): string | null {
	try {
		if (new URL(url).pathname === "/playlist") return null;
	} catch {
		// Not a URL: the pattern below decides.
	}
	return url.match(YOUTUBE_REGEX)?.[1] ?? null;
}

/** Extracts the JSON object that follows `marker` in `html` (balanced braces, string-aware). */
function jsonAfter(html: string, marker: string): unknown {
	const at = html.indexOf(marker);
	if (at < 0) return undefined;
	const start = html.indexOf("{", at + marker.length);
	if (start < 0) return undefined;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < html.length; i++) {
		const ch = html[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) {
				try {
					return JSON.parse(html.slice(start, i + 1));
				} catch {
					return undefined;
				}
			}
		}
	}
	return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatTime(seconds: number): string {
	const whole = Math.max(0, Math.floor(seconds));
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole % 3600) / 60);
	const secs = whole % 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

/** Decodes the tiny XML entity set captions use. */
function decodeEntities(text: string): string {
	return text
		.replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
		.replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;|&#39;/g, "'")
		.replace(/&nbsp;/g, " ");
}

/** Parses a `fmt=json3` caption body into timestamped lines; null when it is not JSON. */
function transcriptFromJson3(body: string): string[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	if (!isRecord(parsed) || !Array.isArray(parsed.events)) return null;
	const lines: string[] = [];
	for (const event of parsed.events) {
		if (!isRecord(event) || !Array.isArray(event.segs)) continue;
		const text = event.segs
			.map((seg) => (isRecord(seg) && typeof seg.utf8 === "string" ? seg.utf8 : ""))
			.join("")
			.replace(/\s+/g, " ")
			.trim();
		if (text === "") continue;
		const startMs = typeof event.tStartMs === "number" ? event.tStartMs : 0;
		lines.push(`[${formatTime(startMs / 1000)}] ${text}`);
	}
	return lines;
}

/** Parses the default XML caption body into timestamped lines. */
function transcriptFromXml(body: string): string[] {
	const lines: string[] = [];
	for (const match of body.matchAll(/<text[^>]*\bstart="([\d.]+)"[^>]*>([\s\S]*?)<\/text>/g)) {
		const text = decodeEntities(match[2]!.replace(/<[^>]*>/g, " "))
			.replace(/\s+/g, " ")
			.trim();
		if (text !== "") lines.push(`[${formatTime(Number(match[1]))}] ${text}`);
	}
	return lines;
}

async function fetchTranscript(
	videoId: string,
	signal?: AbortSignal,
): Promise<{ title: string; author: string; description: string; lines: string[] }> {
	const response = await netFetch(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
		headers: YOUTUBE_HEADERS,
		signal: withTimeout(PAGE_TIMEOUT_MS, signal),
	});
	if (!response.ok) throw new Error(`YouTube answered HTTP ${response.status}`);
	const html = await response.text();
	const player = jsonAfter(html, "ytInitialPlayerResponse = ");
	if (!isRecord(player))
		throw new Error("YouTube watch page carried no player response (the page layout may have changed)");
	const details = isRecord(player.videoDetails) ? player.videoDetails : {};
	const title = typeof details.title === "string" ? details.title : "YouTube video";
	const author = typeof details.author === "string" ? details.author : "";
	const description = typeof details.shortDescription === "string" ? details.shortDescription.trim() : "";
	const captions =
		isRecord(player.captions) && isRecord(player.captions.playerCaptionsTracklistRenderer)
			? player.captions.playerCaptionsTracklistRenderer
			: undefined;
	const tracks = captions !== undefined && Array.isArray(captions.captionTracks) ? captions.captionTracks : [];
	const usable = tracks.filter(
		(track): track is Record<string, unknown> => isRecord(track) && typeof track.baseUrl === "string",
	);
	const english = usable.filter(
		(track) => typeof track.languageCode === "string" && track.languageCode.startsWith("en"),
	);
	const track = english.find((candidate) => candidate.kind !== "asr") ?? english[0] ?? usable[0];
	if (track === undefined) {
		throw new Error(
			"This video has no captions. Add a Gemini API key in Settings → Web Search and pass a prompt to have Gemini analyze the video.",
		);
	}
	const baseUrl = String(track.baseUrl);
	const captionUrl = `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}fmt=json3`;
	const captionResponse = await netFetch(captionUrl, {
		headers: YOUTUBE_HEADERS,
		signal: withTimeout(PAGE_TIMEOUT_MS, signal),
	});
	if (!captionResponse.ok) throw new Error(`YouTube captions answered HTTP ${captionResponse.status}`);
	const body = await captionResponse.text();
	const lines = transcriptFromJson3(body) ?? transcriptFromXml(body);
	if (lines.length === 0) throw new Error("YouTube captions were empty or in an unknown format");
	return { title, author, description, lines };
}

/**
 * Reads a YouTube video: with `prompt` and a Gemini API key, asks Gemini about the video (YouTube URL as `fileData`);
 * otherwise (or when Gemini fails without a key) returns its captions as a timestamped transcript.
 */
export async function fetchYouTube(url: string, options: YouTubeOptions = {}): Promise<YouTubeResult | null> {
	const videoId = youTubeVideoId(url);
	if (videoId === null) return null;
	const canonical = `https://www.youtube.com/watch?v=${videoId}`;
	const prompt = options.prompt?.trim() ?? "";
	const hasGeminiApi = options.geminiKey !== undefined || options.geminiAdc === true || options.geminiGateway === true;
	const browserCookies = options.browserCookies?.trim() ?? "";
	if (prompt !== "" && hasGeminiApi) {
		try {
			const data = await geminiGenerate({
				...(options.geminiKey === undefined ? {} : { apiKey: options.geminiKey }),
				model: options.model ?? DEFAULT_GEMINI_MODEL,
				body: {
					contents: [
						{
							role: "user",
							parts: [{ fileData: { fileUri: canonical } }, { text: prompt }],
						},
					],
				},
				...(options.signal === undefined ? {} : { signal: options.signal }),
				label: "Gemini API",
			});
			const text = geminiAnswerText(data);
			if (text === "")
				return { title: "YouTube video", content: "", error: "Gemini API returned no text about the video" };
			return { title: "YouTube video analysis", content: text };
		} catch (err) {
			if (options.signal?.aborted) throw err;
			return { title: "", content: "", error: `Gemini video analysis failed: ${errorMessage(err)}` };
		}
	}
	if (prompt !== "" && !hasGeminiApi && browserCookies !== "") {
		try {
			const cookies = await geminiWebCookies(browserCookies);
			const text = await queryGeminiWeb(`${prompt}\n\nVideo: ${canonical}`, cookies, {
				...(options.signal === undefined ? {} : { signal: options.signal }),
			});
			return { title: "YouTube video analysis (Gemini Web)", content: text };
		} catch (err) {
			if (options.signal?.aborted) throw err;
			return { title: "", content: "", error: `Gemini Web video analysis failed: ${errorMessage(err)}` };
		}
	}
	try {
		const { title, author, description, lines } = await fetchTranscript(videoId, options.signal);
		const header = [`# ${title}`, author === "" ? "" : `Channel: ${author}`, ""].filter(
			(line, i, all) => line !== "" || i < all.length - 1,
		);
		const parts = [...header];
		if (description !== "") parts.push("## Description", "", description.slice(0, 2_000), "");
		parts.push("## Transcript", "", lines.join("\n"));
		return { title, content: parts.join("\n") };
	} catch (err) {
		if (options.signal?.aborted) throw err;
		return { title: "", content: "", error: errorMessage(err) };
	}
}
