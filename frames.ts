// Video frame extraction with ffmpeg (and yt-dlp for YouTube): parses `timestamp` ("85", "1:23", "1:23:45") and ranges
// ("23:41-25:00") plus `frames` (1–12) into times, grabs frames from a local file or a YouTube stream as JPEG bytes,
// and reports missing tools with install hints. Adapted from pi-web-access's `youtube-extract.ts` and `video-extract.ts`
// (MIT, (c) Nico Bailon).

import { execFileSync } from "node:child_process";

/** A frame extracted at a time: base64 JPEG data and its time in seconds. */
export type ExtractedFrame = { data: string; mimeType: string; timestamp: number };

/** A frame or why one could not be taken. */
export type FrameResult = ExtractedFrame | { error: string };

/** The scale filter every frame uses: fit within 2000×2000 without enlarging. */
const FRAME_SCALE_FILTER = "scale=w='min(2000,iw)':h='min(2000,ih)':force_original_aspect_ratio=decrease";
const MAX_FRAME_BYTES = 10 * 1024 * 1024;
const FRAME_TIMEOUT_MS = 30_000;

/** Parses a timestamp in seconds ("85"), mm:ss ("1:23") or hh:mm:ss ("1:23:45", fractions allowed); null when invalid. */
export function parseTimestamp(value: string): number | null {
	const trimmed = value.trim();
	if (trimmed === "") return null;
	const parts = trimmed.split(":");
	if (parts.length > 3) return null;
	let seconds = 0;
	for (let index = 0; index < parts.length; index++) {
		const part = parts[index]!;
		const number = Number(part);
		if (!Number.isFinite(number) || number < 0) return null;
		if (index < parts.length - 1 && !/^\d+$/.test(part)) return null;
		seconds = seconds * 60 + number;
	}
	return seconds;
}

/** Formats seconds as m:ss or h:mm:ss. */
export function formatTimestamp(seconds: number): string {
	const whole = Math.max(0, Math.round(seconds));
	const hours = Math.floor(whole / 3600);
	const minutes = Math.floor((whole % 3600) / 60);
	const secs = whole % 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`;
}

/** What `planFrames` takes: the timestamp text, frames count, and the video's duration when known. */
export type FramePlanInput = { timestamp?: string; frames?: number; duration?: number | null };

/**
 * Works out which times to extract, or why not: a single timestamp takes one frame (or `frames` spread 5 s apart);
 * a range spreads `frames` (6 by default) evenly from start to end; `frames` alone spreads them across the whole
 * duration (which must then be known). Times past a known duration are an error.
 */
export function planFrames(input: FramePlanInput): { times: number[] } | { error: string } {
	const count = input.frames;
	if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 12)) {
		return { error: "frames must be an integer from 1 to 12" };
	}
	const duration =
		typeof input.duration === "number" && Number.isFinite(input.duration) && input.duration > 0
			? input.duration
			: undefined;
	// A frame exactly at the end of the file decodes nothing: keep half a tenth of a second inside.
	const inside = (time: number): number =>
		duration === undefined ? time : Math.max(0, Math.min(time, Math.max(0, duration - 0.05)));
	const spread = (from: number, to: number, amount: number): number[] =>
		Array.from({ length: amount }, (_, index) => inside(from + ((to - from) * index) / (amount - 1)));
	const raw = input.timestamp?.trim() ?? "";
	if (raw === "") {
		if (count === undefined) return { error: "nothing to extract: pass timestamp, frames, or both" };
		if (duration === undefined) {
			return {
				error: "frames without a timestamp needs the video's duration (YouTube provides it; for a local file ffprobe is needed)",
			};
		}
		if (count === 1) return { times: [0] };
		return { times: spread(0, duration, count) };
	}
	const dash = raw.indexOf("-", 1);
	if (dash > 0) {
		const start = parseTimestamp(raw.slice(0, dash));
		const end = parseTimestamp(raw.slice(dash + 1));
		if (start === null || end === null) return { error: `"${raw}" is not a timestamp range like 23:41-25:00` };
		if (end <= start) return { error: `the range ${raw} must end after it starts` };
		if (duration !== undefined && end > duration) {
			return { error: `the range ${raw} ends past the video's end (${formatTimestamp(duration)})` };
		}
		const frames = count ?? 6;
		if (frames === 1) return { times: [inside(start)] };
		return { times: spread(start, end, frames) };
	}
	const start = parseTimestamp(raw);
	if (start === null)
		return { error: `"${raw}" is not a timestamp (seconds, mm:ss or hh:mm:ss) or a range like 23:41-25:00` };
	if (duration !== undefined && start > duration) {
		return { error: `timestamp ${raw} is past the video's end (${formatTimestamp(duration)})` };
	}
	const frames = count ?? 1;
	const times = Array.from({ length: frames }, (_, index) => start + index * 5);
	if (duration !== undefined) {
		const kept = times.filter((time) => time <= duration).map(inside);
		if (kept.length === 0)
			return { error: `timestamp ${raw} is past the video's end (${formatTimestamp(duration)})` };
		return { times: kept };
	}
	return { times };
}

/** A clear error for a failed ffmpeg/ffprobe/yt-dlp run. */
function toolError(tool: "ffmpeg" | "ffprobe" | "yt-dlp", err: unknown): string {
	const raw = err as { code?: string | number; stderr?: unknown; message?: string };
	const stderr =
		typeof raw?.stderr === "string" ? raw.stderr : Buffer.isBuffer(raw?.stderr) ? raw.stderr.toString("utf-8") : "";
	if (raw?.code === "ENOENT") {
		return tool === "yt-dlp"
			? "yt-dlp is not installed. Install with: brew install yt-dlp"
			: `${tool} is not installed. Install ffmpeg with: brew install ffmpeg`;
	}
	if (raw?.code === "ETIMEDOUT" || /timed? ?out/i.test(raw?.message ?? ""))
		return `${tool} timed out extracting the frame`;
	const message = (stderr || raw?.message || "").replace(/\s+/g, " ").trim().slice(0, 240);
	if (tool === "yt-dlp") {
		const lower = message.toLowerCase();
		if (lower.includes("private")) return "Video is private or unavailable";
		if (lower.includes("sign in")) return "Video is age-restricted and requires authentication";
		if (lower.includes("not available")) return "Video is unavailable in your region or has been removed";
		if (lower.includes("live")) return "Cannot extract frames from a live stream";
	}
	return `${tool} failed: ${message || "unknown error"}`;
}

/** ffmpeg arguments for one JPEG frame from `input` (a file path or a stream URL) at `seconds`. */
function frameArgs(input: string, seconds: number): string[] {
	return [
		"-ss",
		String(seconds),
		"-i",
		input,
		"-frames:v",
		"1",
		"-vf",
		FRAME_SCALE_FILTER,
		"-f",
		"image2pipe",
		"-vcodec",
		"mjpeg",
		"pipe:1",
	];
}

/** Extracts one frame from a local video file (or a stream URL) at `seconds` as JPEG bytes. */
export function extractFrame(input: string, seconds: number): FrameResult {
	try {
		const buffer = execFileSync("ffmpeg", frameArgs(input, seconds), {
			maxBuffer: MAX_FRAME_BYTES,
			timeout: FRAME_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (buffer.length === 0) return { error: "ffmpeg failed: empty output" };
		return { data: buffer.toString("base64"), mimeType: "image/jpeg", timestamp: seconds };
	} catch (err) {
		return { error: toolError("ffmpeg", err) };
	}
}

/** Extracts frames from `input` (a file path or stream URL) at `times`; stops at the first error. */
function extractFramesAt(input: string, times: readonly number[]): { frames: ExtractedFrame[] } | { error: string } {
	const frames: ExtractedFrame[] = [];
	for (const time of times) {
		const frame = extractFrame(input, time);
		if ("error" in frame)
			return { error: frames.length === 0 ? frame.error : `${frame.error} (after ${frames.length} frame(s))` };
		frames.push(frame);
	}
	return { frames };
}

/** Extracts frames from a local video file at `times`; stops at the first error. */
export function extractFramesFromFile(
	path: string,
	times: readonly number[],
): { frames: ExtractedFrame[] } | { error: string } {
	return extractFramesAt(path, times);
}

/** The length in seconds of a local video file, via ffprobe; null when unknown. */
export function probeDuration(path: string): { duration: number | null } | { error: string } {
	try {
		const output = execFileSync(
			"ffprobe",
			["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", path],
			{ timeout: 15_000, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
		).trim();
		const duration = Number.parseFloat(output);
		return { duration: Number.isFinite(duration) && duration > 0 ? duration : null };
	} catch (err) {
		return { error: toolError("ffprobe", err) };
	}
}

/** yt-dlp's stream URL and duration for a YouTube video id. */
export function youTubeStreamInfo(videoId: string): { streamUrl: string; duration: number | null } | { error: string } {
	try {
		const output = execFileSync(
			"yt-dlp",
			["--print", "duration", "-g", `https://www.youtube.com/watch?v=${videoId}`],
			{
				timeout: 20_000,
				encoding: "utf-8",
				stdio: ["ignore", "pipe", "pipe"],
			},
		).trim();
		const lines = output.split(/\r?\n/);
		const rawDuration = lines[0]?.trim();
		const streamUrl = lines[1]?.trim();
		if (!streamUrl) return { error: "yt-dlp failed: missing stream URL" };
		const parsed =
			rawDuration !== undefined && rawDuration !== "" && rawDuration !== "NA"
				? Number.parseFloat(rawDuration)
				: Number.NaN;
		return { streamUrl, duration: Number.isFinite(parsed) ? parsed : null };
	} catch (err) {
		return { error: toolError("yt-dlp", err) };
	}
}

/** Extracts frames from a YouTube video at `times` (yt-dlp for the stream, ffmpeg for the frames). */
export function extractYouTubeFrames(
	videoId: string,
	times: readonly number[],
	info?: { streamUrl: string; duration: number | null },
): { frames: ExtractedFrame[] } | { error: string } {
	const stream = info ?? youTubeStreamInfo(videoId);
	if ("error" in stream) return stream;
	return extractFramesAt(stream.streamUrl, times);
}
