// YouTube videos: captions become a timestamped transcript without any key, and with a Gemini API key and a prompt the
// video URL goes to Gemini as `fileData` and its answer comes back as the content.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchYouTube, youTubeVideoId } from "../youtube.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

describe("youTubeVideoId", () => {
	it("reads watch, shorts, live, embed and youtu.be URLs; ignores playlists and other sites", () => {
		assert.equal(youTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
		assert.equal(youTubeVideoId("https://youtu.be/dQw4w9WgXcQ?t=10"), "dQw4w9WgXcQ");
		assert.equal(youTubeVideoId("https://www.youtube.com/shorts/abcdefghijk"), "abcdefghijk");
		assert.equal(youTubeVideoId("https://www.youtube.com/live/abcdefghijk"), "abcdefghijk");
		assert.equal(youTubeVideoId("https://www.youtube.com/embed/abcdefghijk"), "abcdefghijk");
		assert.equal(youTubeVideoId("https://www.youtube.com/playlist?list=PL123"), null);
		assert.equal(youTubeVideoId("https://example.com/watch?v=dQw4w9WgXcQ"), null);
	});
});

describe("fetchYouTube", () => {
	it("builds a timestamped transcript from the watch page's caption track without any key", async () => {
		const player = {
			videoDetails: { title: "Test Video", author: "Chan", shortDescription: "About it" },
			captions: {
				playerCaptionsTracklistRenderer: {
					captionTracks: [
						{ baseUrl: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en", languageCode: "en" },
					],
				},
			},
		};
		const html = `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(player)}; var other = 1;</script></html>`;
		await withFetch(
			(call) => {
				if (call.url.startsWith("https://www.youtube.com/watch?v=dQw4w9WgXcQ"))
					return text(html, 200, { "content-type": "text/html" });
				if (call.url.startsWith("https://www.youtube.com/api/timedtext")) {
					return json({
						events: [
							{ tStartMs: 0, segs: [{ utf8: "Hello " }, { utf8: "world" }] },
							{ tStartMs: 65_000, segs: [{ utf8: "Second line" }] },
						],
					});
				}
				throw new Error(`unexpected fetch ${call.url}`);
			},
			async () => {
				const video = await fetchYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
				assert.equal(video?.error, undefined);
				assert.equal(video?.title, "Test Video");
				const content = video?.content ?? "";
				assert.match(content, /Channel: Chan/);
				assert.match(content, /## Description\n\nAbout it/);
				assert.match(content, /\[0:00\] Hello world/);
				assert.match(content, /\[1:05\] Second line/);
			},
		);
	});

	it("asks Gemini about the video with a prompt and a key, sending the YouTube URL as fileData", async () => {
		await withFetch(
			(call) => {
				assert.equal(
					call.url,
					"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.6-flash:generateContent",
				);
				assert.equal(call.headers.get("x-goog-api-key"), "gem-key");
				const body = JSON.parse(call.body ?? "{}");
				assert.equal(body.contents[0].parts[0].fileData.fileUri, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
				assert.equal(body.contents[0].parts[1].text, "What is shown?");
				return json({ candidates: [{ content: { parts: [{ text: "A demo of Pi Roam." }] } }] });
			},
			async () => {
				const video = await fetchYouTube("https://youtu.be/dQw4w9WgXcQ", {
					prompt: "What is shown?",
					geminiKey: "gem-key",
				});
				assert.equal(video?.error, undefined);
				assert.equal(video?.content, "A demo of Pi Roam.");
			},
		);
	});

	it("says to add a Gemini key when a video has no captions", async () => {
		const player = { videoDetails: { title: "No Captions", author: "Chan" } };
		await withFetch(
			() => text(`<script>var ytInitialPlayerResponse = ${JSON.stringify(player)};</script>`),
			async () => {
				const video = await fetchYouTube("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
				assert.match(video?.error ?? "", /no captions.*Gemini API key/i);
			},
		);
		assert.equal(await fetchYouTube("https://example.com/page"), null);
	});
});
