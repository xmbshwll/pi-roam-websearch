// Gemini Web: cookie value decryption (v10 AES-CBC), browser-cookie setting parsing, the StreamGenerate response
// parser, URL extraction from answers, and the cookie-bearing query flow against a stubbed network.

import assert from "node:assert/strict";
import { createCipheriv, pbkdf2Sync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	decryptCookieValue,
	decryptWindowsCookieValue,
	geminiCookiesFromDevTools,
	parseBrowserCookiesPreference,
	parseDevToolsEndpoint,
	validBrowserCookiesSetting,
	windowsBrowserExecutable,
} from "../chrome-cookies.ts";
import { DEFAULT_GEMINI_WEB_MODEL, parseGeminiWebResponse, queryGeminiWeb, resultsFromAnswer } from "../gemini-web.ts";
import { text, withFetch } from "./fetch-stub.ts";

function encryptV10(value: string, key: Buffer): Uint8Array {
	const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
	cipher.setAutoPadding(false);
	const raw = Buffer.from(value, "utf-8");
	const padLength = 16 - (raw.length % 16);
	const padded = Buffer.concat([raw, Buffer.alloc(padLength, padLength)]);
	return Buffer.concat([Buffer.from("v10"), cipher.update(padded), cipher.final()]);
}

function encryptWindowsV10(value: string, key: Buffer): Uint8Array {
	const nonce = Buffer.alloc(12, 7);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	const ciphertext = Buffer.concat([cipher.update(Buffer.from(value, "utf-8")), cipher.final()]);
	return Buffer.concat([Buffer.from("v10"), nonce, ciphertext, cipher.getAuthTag()]);
}

describe("cookie decryption and settings", () => {
	it("decrypts a v10 cookie and strips a 32-byte host hash on schema version 24+", () => {
		const key = pbkdf2Sync("password", "saltysalt", 1003, 16, "sha1");
		assert.equal(decryptCookieValue(encryptV10("value=abc", key), key, false), "value=abc");
		const hashed = Buffer.concat([Buffer.alloc(32, 0x7a), Buffer.from("value=xyz", "utf-8")]);
		assert.equal(decryptCookieValue(encryptV10(hashed.toString("latin1"), key), key, true), "value=xyz");
		assert.equal(decryptCookieValue(Buffer.from("v20nope"), key, false), null);
	});

	it("decrypts a Windows v10 AES-256-GCM cookie, with or without the 32-byte host hash", () => {
		const key = Buffer.alloc(32, 0x42);
		assert.equal(decryptWindowsCookieValue(encryptWindowsV10("psid-value", key), key, false), "psid-value");
		const hashed = Buffer.concat([Buffer.alloc(32, 0x11), Buffer.from("hashed-value", "utf-8")]);
		assert.equal(
			decryptWindowsCookieValue(encryptWindowsV10(hashed.toString("latin1"), key), key, true),
			"hashed-value",
		);
		assert.equal(decryptWindowsCookieValue(Buffer.from("v20not-v10"), key, false), null);
		assert.equal(
			decryptWindowsCookieValue(encryptWindowsV10("x", Buffer.alloc(32, 1)), Buffer.alloc(32, 2), false),
			null,
		);
	});

	it("reads the DevTools endpoint and picks only Gemini's google.com cookies", () => {
		assert.equal(
			parseDevToolsEndpoint("starting...\nDevTools listening on ws://127.0.0.1:9222/devtools/browser/abc-123\n"),
			"ws://127.0.0.1:9222/devtools/browser/abc-123",
		);
		assert.equal(parseDevToolsEndpoint("no endpoint here"), null);
		const cookies = geminiCookiesFromDevTools([
			{ name: "__Secure-1PSID", value: "psid", domain: ".google.com" },
			{ name: "__Secure-1PSIDTS", value: "sidts", domain: "accounts.google.com" },
			{ name: "__Secure-1PSID", value: "other", domain: "example.com" },
			{ name: "not-a-gemini-cookie", value: "x", domain: ".google.com" },
			{ name: "NID", value: "", domain: ".google.com" },
		]);
		assert.deepEqual(cookies, { "__Secure-1PSID": "psid", "__Secure-1PSIDTS": "sidts" });
	});

	it("finds a Windows browser executable from environment folders", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-roam-win-exe-"));
		try {
			const local = join(root, "Local");
			const program = join(root, "Program");
			const exeDir = join(local, "Google", "Chrome", "Application");
			mkdirSync(exeDir, { recursive: true });
			const exe = join(exeDir, "chrome.exe");
			writeFileSync(exe, "");
			assert.equal(windowsBrowserExecutable("chrome", { LOCALAPPDATA: local, ProgramFiles: program }), exe);
			assert.equal(windowsBrowserExecutable("brave", { LOCALAPPDATA: local, ProgramFiles: program }), null);
			const edgeDir = join(program, "Microsoft", "Edge", "Application");
			mkdirSync(edgeDir, { recursive: true });
			const edge = join(edgeDir, "msedge.exe");
			writeFileSync(edge, "");
			assert.equal(
				windowsBrowserExecutable("edge", {
					LOCALAPPDATA: local,
					ProgramFiles: program,
					"ProgramFiles(x86)": program,
				}),
				edge,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("parses browser-cookie settings and rejects unknown browsers or paths", () => {
		assert.deepEqual(parseBrowserCookiesPreference("on"), {});
		assert.deepEqual(parseBrowserCookiesPreference("chrome:Profile 2"), { browser: "chrome", profile: "Profile 2" });
		assert.deepEqual(parseBrowserCookiesPreference("brave"), { browser: "brave" });
		assert.deepEqual(parseBrowserCookiesPreference("edge:Default"), { browser: "edge", profile: "Default" });
		assert.equal(parseBrowserCookiesPreference(""), null);
		assert.equal(parseBrowserCookiesPreference("netscape"), null);
		assert.equal(parseBrowserCookiesPreference("chrome:../evil"), null);
		assert.equal(validBrowserCookiesSetting(""), true);
		assert.equal(validBrowserCookiesSetting("arc"), true);
		assert.equal(validBrowserCookiesSetting("nope"), false);
	});
});

describe("Gemini Web response parsing", () => {
	it("picks the latest non-empty candidate's text from the StreamGenerate envelope", () => {
		const candidate = [null, ["Gemini web answer"]];
		const inner = [null, null, null, null, [candidate]];
		const part = [null, null, JSON.stringify(inner)];
		const body = `)]}'\n${JSON.stringify([part, null])}`;
		assert.equal(parseGeminiWebResponse(body).text, "Gemini web answer");
		assert.throws(() => parseGeminiWebResponse("not json"), /did not contain a JSON payload/);
	});

	it("pulls cited URLs from an answer, deduplicated and filtered by domains", () => {
		const answer =
			"See https://pi.dev/a and https://pi.dev/a again, plus https://bad.example/x and https://pi.dev/b.";
		const results = resultsFromAnswer(answer, { numResults: 5, domainFilter: ["pi.dev", "-bad.example"] });
		assert.deepEqual(
			results.map((result) => result.url),
			["https://pi.dev/a", "https://pi.dev/b"],
		);
		assert.equal(results[0]?.title, "pi.dev");
	});
});

describe("queryGeminiWeb", () => {
	it("reads the at token from the app page, posts StreamGenerate with cookies and the model header, and parses the answer", async () => {
		const candidate = [null, ["Answer from Gemini Web"]];
		const inner = [null, null, null, null, [candidate]];
		const envelope = `)]}'\n${JSON.stringify([[null, null, JSON.stringify(inner)]])}`;
		let calls = 0;
		await withFetch(
			(call) => {
				calls++;
				if (call.url === "https://gemini.google.com/app") {
					assert.equal(call.headers.get("cookie"), "__Secure-1PSID=psid; __Secure-1PSIDTS=ts");
					return text('<html><script>window._data = {"SNlM0e":"tok-123"};</script></html>');
				}
				if (call.url.includes("/StreamGenerate")) {
					assert.equal(call.headers.get("cookie"), "__Secure-1PSID=psid; __Secure-1PSIDTS=ts");
					assert.equal(
						call.headers.get("x-goog-ext-525001261-jspb"),
						'[1,null,null,null,"9d8ca3786ebdfbea",null,null,0,[4]]',
					);
					const params = new URLSearchParams(call.body ?? "");
					assert.equal(params.get("at"), "tok-123");
					assert.match(params.get("f.req") ?? "", /What is new\?/);
					return text(envelope);
				}
				throw new Error(`unexpected fetch ${call.url}`);
			},
			async () => {
				const cookies = { "__Secure-1PSID": "psid", "__Secure-1PSIDTS": "ts" };
				const answer = await queryGeminiWeb("What is new?", cookies);
				assert.equal(answer, "Answer from Gemini Web");
				assert.equal(calls, 2);
				void getDefaultModel();
			},
		);
		await assert.rejects(
			queryGeminiWeb("q", { "__Secure-1PSID": "psid" }, { model: "unknown-model" }),
			/Gemini Web does not support model unknown-model/,
		);
	});
});

function getDefaultModel(): string {
	return DEFAULT_GEMINI_WEB_MODEL;
}
