// Video frame planning (timestamps, ranges, counts, duration checks) and extraction through ffmpeg/yt-dlp, using tiny
// fake executables on PATH so no real tools or videos are needed.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
	extractFramesFromFile,
	extractYouTubeFrames,
	formatTimestamp,
	parseTimestamp,
	planFrames,
	probeDuration,
	youTubeStreamInfo,
} from "../frames.ts";

describe("timestamps and frame plans", () => {
	it("parses seconds, mm:ss and hh:mm:ss and formats them back", () => {
		assert.equal(parseTimestamp("85"), 85);
		assert.equal(parseTimestamp("1:23"), 83);
		assert.equal(parseTimestamp("1:02:03"), 3723);
		assert.equal(parseTimestamp("0.5"), 0.5);
		assert.equal(parseTimestamp("1:2:3:4"), null);
		assert.equal(parseTimestamp("abc"), null);
		assert.equal(formatTimestamp(83), "1:23");
		assert.equal(formatTimestamp(3723), "1:02:03");
	});

	it("plans a single timestamp, spaced frames, a range spread and duration-wide frames; refuses past-the-end and bad input", () => {
		assert.deepEqual(planFrames({ timestamp: "1:23" }), { times: [83] });
		assert.deepEqual(planFrames({ timestamp: "10", frames: 3 }), { times: [10, 15, 20] });
		assert.deepEqual(planFrames({ timestamp: "10-20", frames: 3 }), { times: [10, 15, 20] });
		assert.deepEqual(planFrames({ timestamp: "10-20", frames: 2 }), { times: [10, 20] });
		assert.deepEqual(planFrames({ frames: 3, duration: 60 }), { times: [0, 30, 59.95] });
		assert.deepEqual(planFrames({ timestamp: "100", frames: 3, duration: 105 }), { times: [100, 104.95] });
		assert.match((planFrames({ frames: 3 }) as { error: string }).error, /needs the video's duration/);
		assert.match((planFrames({ timestamp: "100", duration: 50 }) as { error: string }).error, /past the video's end/);
		assert.match((planFrames({ timestamp: "20-10" }) as { error: string }).error, /must end after it starts/);
		assert.match((planFrames({ timestamp: "abc" }) as { error: string }).error, /is not a timestamp/);
		assert.match((planFrames({ timestamp: "1", frames: 13 }) as { error: string }).error, /from 1 to 12/);
		assert.match((planFrames({}) as { error: string }).error, /pass timestamp, frames, or both/);
	});
});

const dirs: string[] = [];
const originalPath = process.env.PATH;
after(() => {
	process.env.PATH = originalPath;
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function fakeTools(scripts: Record<string, string>): void {
	const dir = mkdtempSync(join(tmpdir(), "pi-roam-web-search-bin-"));
	dirs.push(dir);
	for (const [name, body] of Object.entries(scripts)) {
		const file = join(dir, name);
		writeFileSync(file, `#!/bin/sh\n${body}\n`);
		chmodSync(file, 0o755);
	}
	process.env.PATH = `${dir}:${originalPath ?? ""}`;
}

describe("frame extraction with fake tools", () => {
	it("extracts frames from a local file and from YouTube via yt-dlp, and reads duration with ffprobe", () => {
		fakeTools({
			ffmpeg: `printf '\\377\\330\\377\\340FAKEJPEG'`,
			ffprobe: `echo 125.5`,
			"yt-dlp": `printf '120\\nhttps://stream.example/video\\n'`,
		});
		const one = extractFramesFromFile("/videos/clip.mp4", [1, 2]);
		assert.equal("frames" in one && one.frames.length, 2);
		assert.equal("frames" in one && one.frames[0]?.mimeType, "image/jpeg");
		assert.equal("frames" in one && one.frames[1]?.timestamp, 2);
		assert.equal(
			"frames" in one && Buffer.from(one.frames[0]!.data, "base64").subarray(0, 2).toString("hex"),
			"ffd8",
		);
		const info = youTubeStreamInfo("dQw4w9WgXcQ");
		assert.deepEqual(info, { streamUrl: "https://stream.example/video", duration: 120 });
		const yt = extractYouTubeFrames("dQw4w9WgXcQ", [5, 10], info as { streamUrl: string; duration: number });
		assert.equal("frames" in yt && yt.frames.length, 2);
		const probed = probeDuration("/videos/clip.mp4");
		assert.deepEqual(probed, { duration: 125.5 });
	});

	it("names a missing tool with its install hint", () => {
		const empty = mkdtempSync(join(tmpdir(), "pi-roam-web-search-empty-"));
		dirs.push(empty);
		process.env.PATH = empty;
		const frame = extractFramesFromFile("/videos/clip.mp4", [1]);
		assert.match("error" in frame ? frame.error : "", /ffmpeg is not installed/);
		const info = youTubeStreamInfo("dQw4w9WgXcQ");
		assert.match("error" in info ? info.error : "", /yt-dlp is not installed/);
	});
});
