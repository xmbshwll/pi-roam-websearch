// Reading pages: HTML becomes readable Markdown (Readability, with a plain-text fallback), raw mode returns the body
// as it is, binary and PDF bodies are refused with a clear message, and the SSRF guard runs before any request.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchPage, MAX_PAGE_CHARS, readableFromHtml } from "../extract.ts";
import type { LookupAddress } from "../ssrf.ts";
import { text, withFetch } from "./fetch-stub.ts";

const PUBLIC = async (): Promise<LookupAddress[]> => [{ address: "93.184.216.34", family: 4 }];

function articleHtml(): string {
	const paragraph =
		"Pi Roam is an agentic operating system for people and agents working together in sessions inside workspaces. ";
	return `<!doctype html><html><head><title>Pi Roam — Overview</title></head><body>
		<article>
			<h1>Pi Roam</h1>
			<p>${paragraph.repeat(6)}</p>
			<h2>Plugins</h2>
			<p>${paragraph.repeat(4)}</p>
		</article></body></html>`;
}

describe("readableFromHtml", () => {
	it("extracts the article as Markdown with its title", () => {
		const page = readableFromHtml(articleHtml(), "https://pi.dev/roam");
		assert.equal(page.title, "Pi Roam — Overview");
		assert.match(page.content, /Pi Roam/);
		assert.match(page.content, /## Plugins/);
		assert.equal(page.content.includes("<h1>"), false);
	});

	it("falls back to the page's visible text when there is no article to read", () => {
		const minimal =
			"<html><head><title>Small</title></head><body><div>Only a few words here.</div><script>ignore()</script></body></html>";
		const page = readableFromHtml(minimal, "https://pi.dev/small");
		assert.equal(page.title, "Small");
		assert.equal(page.content.includes("Only a few words here."), true);
		assert.equal(page.content.includes("ignore()"), false);
	});
});

describe("fetchPage", () => {
	it("fetches an HTML page with the public lookup and answers Markdown", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.url, "https://pi.dev/roam");
				assert.equal(call.headers.get("accept")?.includes("text/html"), true);
				return text(articleHtml(), 200, { "content-type": "text/html; charset=utf-8" });
			},
			async () => {
				const page = await fetchPage("https://pi.dev/roam", { lookup: PUBLIC });
				assert.equal(page.error, undefined);
				assert.equal(page.title, "Pi Roam — Overview");
				assert.match(page.content, /## Plugins/);
				assert.equal(page.mimeType, "text/html");
			},
		);
	});

	it("returns textual bodies exactly in raw mode", async () => {
		const body = '{"hello":"world"}\n';
		await withFetch(
			() => text(body, 200, { "content-type": "application/json" }),
			async () => {
				const page = await fetchPage("https://pi.dev/api", { mode: "raw", lookup: PUBLIC });
				assert.equal(page.content, body);
				assert.equal(page.mimeType, "application/json");
			},
		);
	});

	it("decodes a non-UTF-8 charset when the header names one", async () => {
		const bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in latin-1
		await withFetch(
			() => new Response(bytes, { status: 200, headers: { "content-type": "text/plain; charset=iso-8859-1" } }),
			async () => {
				const page = await fetchPage("https://pi.dev/notes.txt", { mode: "raw", lookup: PUBLIC });
				assert.equal(page.content, "café");
			},
		);
	});

	it("reports an HTTP error status with the URL's own text empty", async () => {
		await withFetch(
			() =>
				new Response("missing", {
					status: 404,
					statusText: "Not Found",
					headers: { "content-type": "text/plain" },
				}),
			async () => {
				const page = await fetchPage("https://pi.dev/missing", { lookup: PUBLIC });
				assert.equal(page.content, "");
				assert.equal(page.error, "HTTP 404: Not Found");
			},
		);
	});

	it("names PDF and unsupported content types instead of returning gibberish", async () => {
		await withFetch(
			() => new Response("%PDF-1.7", { status: 200, headers: { "content-type": "application/pdf" } }),
			async () => {
				const pdf = await fetchPage("https://pi.dev/doc.pdf", { lookup: PUBLIC });
				assert.match(pdf.error ?? "", /PDF reading is not supported yet/);
			},
		);
		await withFetch(
			() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "application/zip" } }),
			async () => {
				const zip = await fetchPage("https://pi.dev/archive.zip", { lookup: PUBLIC });
				assert.equal(zip.error, "Unsupported content type: application/zip");
			},
		);
	});

	it("refuses binary bytes under a textual content type and bodies past the size limit", async () => {
		await withFetch(
			() =>
				new Response(new Uint8Array([0x61, 0x00, 0x62]), {
					status: 200,
					headers: { "content-type": "text/plain" },
				}),
			async () => {
				const page = await fetchPage("https://pi.dev/bin", { lookup: PUBLIC });
				assert.match(page.error ?? "", /Unsupported binary content/);
			},
		);
		await withFetch(
			() => new Response("x".repeat(6 * 1024 * 1024), { status: 200, headers: { "content-type": "text/plain" } }),
			async () => {
				const page = await fetchPage("https://pi.dev/huge", { lookup: PUBLIC });
				assert.match(page.error ?? "", /Response too large/);
			},
		);
	});

	it("cuts a page past the character limit, saying so", async () => {
		await withFetch(
			() => text("y".repeat(MAX_PAGE_CHARS + 100), 200, { "content-type": "text/plain" }),
			async () => {
				const page = await fetchPage("https://pi.dev/long", { mode: "raw", lookup: PUBLIC });
				assert.equal(page.content.startsWith("y".repeat(100)), true);
				assert.match(page.content, /\[Content cut at 400,000 characters; 100 more not shown\]$/);
			},
		);
	});

	it("refuses loopback, private and file URLs before any request is made", async () => {
		await withFetch(
			() => {
				throw new Error("no request expected");
			},
			async (calls) => {
				for (const url of [
					"http://127.0.0.1/admin",
					"http://localhost:3000/",
					"http://10.0.0.5/",
					"file:///etc/passwd",
				]) {
					const page = await fetchPage(url, { lookup: PUBLIC });
					assert.notEqual(page.error, undefined, url);
					assert.equal(page.content, "", url);
				}
				assert.equal(calls.length, 0);
			},
		);
	});
});
