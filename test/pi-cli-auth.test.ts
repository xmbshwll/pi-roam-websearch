// Pi CLI sign-ins for the standalone MCP server: availability through `pi auth check`, bearer tokens through
// `pi auth print-bearer-token`, caching, clear failures, and search routing with Codex and Kimi Code.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { authorizePiCliProvider, clearPiCliAuthCache, discoverPiCliProviders } from "../pi-cli-auth.ts";
import type { SearchConfig } from "../search.ts";
import { searchQuery } from "../search.ts";
import { text, unexpected, withFetch } from "./fetch-stub.ts";

const FAKE_PI = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_PI_LOG"
kind="$2"
provider=""
shift 2
while [ $# -gt 0 ]; do
	case "$1" in
		--provider) provider="$2"; shift 2 ;;
		*) shift ;;
	esac
done
if [ "$kind" = "check" ]; then
	case "$provider" in
		openai-codex|kimi-coding)
			printf '{"status":"ready","provider":"%s","authType":"oauth"}\\n' "$provider"
			exit 0
			;;
		*)
			printf '{"status":"not_ready","provider":"%s","reason":"credentials_not_configured"}\\n' "$provider"
			exit 1
			;;
	esac
fi
if [ "$kind" = "print-bearer-token" ]; then
	case "$provider" in
		openai-codex) printf 'cli-token-openai-codex\\n'; exit 0 ;;
		kimi-coding) printf 'cli-token-kimi-coding\\n'; exit 0 ;;
		*) echo "Error: unknown provider" >&2; exit 1 ;;
	esac
fi
echo "unexpected args: $*" >&2
exit 1
`;

describe("Pi CLI sign-ins outside sessions", () => {
	let dir = "";
	let fakePi = "";
	let log = "";
	const previousBin = process.env.PI_ROAM_MCP_PI_BIN;
	const previousLog = process.env.FAKE_PI_LOG;

	before(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-roam-web-search-cli-auth-"));
		fakePi = join(dir, "pi");
		log = join(dir, "calls.log");
		writeFileSync(fakePi, FAKE_PI);
		chmodSync(fakePi, 0o755);
		process.env.FAKE_PI_LOG = log;
	});

	beforeEach(() => {
		process.env.PI_ROAM_MCP_PI_BIN = fakePi;
		clearPiCliAuthCache();
	});

	after(() => {
		clearPiCliAuthCache();
		if (previousBin === undefined) delete process.env.PI_ROAM_MCP_PI_BIN;
		else process.env.PI_ROAM_MCP_PI_BIN = previousBin;
		if (previousLog === undefined) delete process.env.FAKE_PI_LOG;
		else process.env.FAKE_PI_LOG = previousLog;
		rmSync(dir, { recursive: true, force: true });
	});

	it("discovers signed-in providers through pi auth check and caches the answer briefly", async () => {
		assert.deepEqual(await discoverPiCliProviders(), ["openai-codex", "kimi-coding"]);
		const first = readFileSync(log, "utf8").trim().split("\n");
		assert.equal(first.length, 2);
		assert.ok(first.some((line) => line.includes("auth check --provider openai-codex --json --no-refresh")));
		assert.ok(first.some((line) => line.includes("auth check --provider kimi-coding --json --no-refresh")));

		assert.deepEqual(await discoverPiCliProviders(), ["openai-codex", "kimi-coding"]);
		assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);

		clearPiCliAuthCache();
		await discoverPiCliProviders();
		assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 4);
	});

	it("reads a bearer token through pi auth print-bearer-token without exposing failures as tokens", async () => {
		assert.deepEqual(await authorizePiCliProvider("openai-codex"), { apiKey: "cli-token-openai-codex" });
		assert.deepEqual(await authorizePiCliProvider("kimi-coding"), { apiKey: "cli-token-kimi-coding" });
	});

	it("explains how to install or sign in with the Pi CLI when it cannot provide a token", async () => {
		process.env.PI_ROAM_MCP_PI_BIN = join(dir, "missing-pi");
		clearPiCliAuthCache();
		assert.deepEqual(await discoverPiCliProviders(), []);
		await assert.rejects(
			authorizePiCliProvider("openai-codex"),
			/Pi CLI: install it on PATH or set PI_ROAM_MCP_PI_BIN.*pi auth login openai-codex/,
		);

		process.env.PI_ROAM_MCP_PI_BIN = fakePi;
		// A provider the fake CLI does not print a token for.
		const failing = join(dir, "pi-failing");
		writeFileSync(
			failing,
			'#!/bin/sh\nif [ "$2" = "print-bearer-token" ]; then echo \'Error: not configured\' >&2; exit 1; fi\nexit 1\n',
		);
		chmodSync(failing, 0o755);
		process.env.PI_ROAM_MCP_PI_BIN = failing;
		await assert.rejects(
			authorizePiCliProvider("kimi-coding"),
			/could not give a bearer token: Error: not configured.*pi auth login kimi-coding/,
		);
	});

	it("routes auto searches to Codex and explicit searches to Kimi Code through the CLI credentials", async () => {
		const config: SearchConfig = {
			provider: "auto",
			searxngUrl: "",
			keys: {},
			piProviders: await discoverPiCliProviders(),
			piAuth: (providerType) => authorizePiCliProvider(providerType),
		};
		const events = `data: ${JSON.stringify({
			type: "response.completed",
			response: {
				output: [
					{
						type: "message",
						content: [
							{
								type: "output_text",
								text: "CLI Codex answer.",
								annotations: [{ type: "url_citation", url: "https://pi.dev/codex", title: "Codex" }],
							},
						],
					},
				],
			},
		})}\n\n`;
		await withFetch(
			(call) => {
				if (call.url === "https://chatgpt.com/backend-api/codex/responses") {
					assert.equal(call.headers.get("authorization"), "Bearer cli-token-openai-codex");
					return text(events, 200, { "content-type": "text/event-stream" });
				}
				if (call.url === "https://api.kimi.com/coding/v1/search") {
					assert.equal(call.headers.get("authorization"), "Bearer cli-token-kimi-coding");
					return text(
						JSON.stringify({
							search_results: [{ url: "https://pi.dev/kimi", title: "Kimi", snippet: "Kimi result." }],
						}),
						200,
						{ "content-type": "application/json" },
					);
				}
				if (call.url.startsWith("https://mcp.exa.ai/mcp")) return text("unavailable", 500);
				return unexpected(call);
			},
			async (calls) => {
				const auto = await searchQuery("pi roam", { numResults: 5 }, config);
				assert.equal(auto.provider, "openai-codex");
				assert.equal(auto.answer, "CLI Codex answer.");
				assert.deepEqual(
					auto.results.map((result) => result.url),
					["https://pi.dev/codex"],
				);

				const kimi = await searchQuery("pi roam", { numResults: 5 }, config, "kimi-coding");
				assert.equal(kimi.provider, "kimi-coding");
				assert.deepEqual(
					kimi.results.map((result) => result.url),
					["https://pi.dev/kimi"],
				);
				assert.equal(
					calls.filter((call) => call.url === "https://chatgpt.com/backend-api/codex/responses").length,
					1,
				);
			},
		);
	});
});
