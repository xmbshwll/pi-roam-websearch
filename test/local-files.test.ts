// Local files and Gemini ADC: local images, text and PDFs read only with allowLocal; local videos through Gemini's
// Files API with a prompt; and Google ADC tokens minted from an authorized_user file.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fetchPage, localFilePath } from "../extract.ts";
import { adcAccessToken, clearAdcCache } from "../gemini-adc.ts";
import { json, withFetch } from "./fetch-stub.ts";
import { makePdf, ONE_PIXEL_PNG } from "./make-pdf.ts";

const dirs: string[] = [];
after(async () => {
	for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-web-search-local-"));
	dirs.push(dir);
	return dir;
}

describe("localFilePath", () => {
	it("reads absolute paths, ~/ paths and file URLs; rejects other strings", () => {
		assert.equal(localFilePath("/tmp/a.txt"), "/tmp/a.txt");
		assert.equal(localFilePath("~/a.txt")?.endsWith("/a.txt"), true);
		assert.equal(localFilePath("file:///tmp/a%20b.txt"), "/tmp/a b.txt");
		assert.equal(localFilePath("https://example.com/a"), null);
		assert.equal(localFilePath("relative/path"), null);
	});
});

describe("fetchPage on local files", () => {
	it("refuses local paths without allowLocal, saying Work on This device is needed", async () => {
		const dir = await tempDir();
		const file = join(dir, "note.txt");
		await writeFile(file, "hello");
		const page = await fetchPage(file);
		assert.match(page.error ?? "", /Work on This device/);
		assert.equal(page.content, "");
	});

	it("reads local images (as image blocks), text, markdown and PDFs with allowLocal", async () => {
		const dir = await tempDir();
		const png = join(dir, "pixel.png");
		await writeFile(png, ONE_PIXEL_PNG);
		const image = await fetchPage(png, { allowLocal: true });
		assert.equal(image.error, undefined);
		assert.equal(image.image?.mimeType, "image/png");
		assert.equal(image.image?.data, ONE_PIXEL_PNG.toString("base64"));
		assert.equal(image.image?.width, 1);
		assert.equal(image.image?.height, 1);
		assert.equal(image.title, "pixel.png");

		const md = join(dir, "notes.md");
		await writeFile(md, "# Notes\n\nSome local text.");
		const note = await fetchPage(md, { allowLocal: true });
		assert.equal(note.content, "# Notes\n\nSome local text.");

		const pdfPath = join(dir, "doc.pdf");
		await writeFile(pdfPath, makePdf("Local PDF text"));
		const pdf = await fetchPage(pdfPath, { allowLocal: true });
		assert.equal(pdf.error, undefined);
		assert.match(pdf.content, /Local PDF text/);
		assert.match(pdf.content, /Pages: 1/);

		const missing = await fetchPage(join(dir, "missing.txt"), { allowLocal: true });
		assert.match(missing.error ?? "", /Local file not found/);

		const binary = join(dir, "data.bin");
		await writeFile(binary, new Uint8Array([1, 2, 3]));
		const unsupported = await fetchPage(binary, { allowLocal: true });
		assert.match(unsupported.error ?? "", /Unsupported local file type: \.bin/);
	});

	it("asks for a prompt and Gemini credentials for a local video, then analyses it through the Files API", async () => {
		const dir = await tempDir();
		const video = join(dir, "clip.mp4");
		await writeFile(video, new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]));

		const noPrompt = await fetchPage(video, { allowLocal: true });
		assert.match(noPrompt.error ?? "", /needs `prompt`/);
		const noKey = await fetchPage(video, { allowLocal: true, prompt: "What is shown?" });
		assert.match(noKey.error ?? "", /needs a Gemini API key/);

		await withFetch(
			(call) => {
				if (call.url === "https://generativelanguage.googleapis.com/upload/v1beta/files") {
					assert.equal(call.headers.get("x-goog-upload-protocol"), "resumable");
					assert.equal(call.headers.get("x-goog-upload-header-content-type"), "video/mp4");
					assert.equal(call.headers.get("x-goog-api-key"), "gem-key");
					return new Response(JSON.stringify({ file: { name: "files/abc" } }), {
						status: 200,
						headers: { "x-goog-upload-url": "https://upload.example/session" },
					});
				}
				if (call.url === "https://upload.example/session") {
					assert.equal(call.headers.get("x-goog-upload-command"), "upload, finalize");
					return json({ file: { name: "files/abc", uri: "https://files.example/files/abc", state: "ACTIVE" } });
				}
				if (call.url.includes(":generateContent")) {
					const body = JSON.parse(call.body ?? "{}");
					assert.deepEqual(body.contents[0].parts[0].fileData, {
						fileUri: "https://files.example/files/abc",
						mimeType: "video/mp4",
					});
					assert.equal(body.contents[0].parts[1].text, "What is shown?");
					return json({ candidates: [{ content: { parts: [{ text: "A test clip." }] } }] });
				}
				throw new Error(`unexpected fetch ${call.url}`);
			},
			async () => {
				const page = await fetchPage(video, { allowLocal: true, prompt: "What is shown?", geminiKey: "gem-key" });
				assert.equal(page.error, undefined);
				assert.equal(page.title, "Video analysis: clip.mp4");
				assert.equal(page.content, "A test clip.");
			},
		);
	});
});

describe("Google ADC", () => {
	it("mints an access token from an authorized_user ADC file and caches it", async () => {
		const dir = await tempDir();
		const adcFile = join(dir, "adc.json");
		await writeFile(
			adcFile,
			JSON.stringify({
				type: "authorized_user",
				client_id: "cid",
				client_secret: "csecret",
				refresh_token: "rtoken",
			}),
		);
		const previous = process.env.GOOGLE_APPLICATION_CREDENTIALS;
		process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
		clearAdcCache();
		try {
			let tokenCalls = 0;
			await withFetch(
				(call) => {
					assert.equal(call.url, "https://oauth2.googleapis.com/token");
					tokenCalls++;
					assert.match(call.body ?? "", /grant_type=refresh_token/);
					assert.match(call.body ?? "", /refresh_token=rtoken/);
					return json({ access_token: "adc-token-1", expires_in: 3600 });
				},
				async () => {
					assert.equal(await adcAccessToken(), "adc-token-1");
					assert.equal(await adcAccessToken(), "adc-token-1");
					assert.equal(tokenCalls, 1);
				},
			);
		} finally {
			clearAdcCache();
			if (previous === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
			else process.env.GOOGLE_APPLICATION_CREDENTIALS = previous;
		}
	});
});
