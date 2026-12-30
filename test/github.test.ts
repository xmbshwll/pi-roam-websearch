// GitHub URLs read through the REST API: a repository's metadata, README and file tree; a file's raw content; an
// issue or pull request with its comments; URL parsing and the token header.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchGitHub, parseGitHubUrl } from "../github.ts";
import { json, text, withFetch } from "./fetch-stub.ts";

describe("parseGitHubUrl", () => {
	it("reads repos, blobs, trees, issues and pull requests; ignores other hosts and malformed paths", () => {
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/tool"), { kind: "repo", owner: "acme", repo: "tool" });
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/tool.git"), {
			kind: "repo",
			owner: "acme",
			repo: "tool",
		});
		assert.deepEqual(parseGitHubUrl("https://www.github.com/acme/tool/blob/main/src/a.ts"), {
			kind: "blob",
			owner: "acme",
			repo: "tool",
			ref: "main",
			path: "src/a.ts",
		});
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/tool/tree/main/src/lib"), {
			kind: "tree",
			owner: "acme",
			repo: "tool",
			ref: "main",
			path: "src/lib",
		});
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/tool/issues/42"), {
			kind: "issue",
			owner: "acme",
			repo: "tool",
			number: 42,
			pull: false,
		});
		assert.equal(parseGitHubUrl("https://github.com/acme/tool/pull/7")?.kind, "issue");
		assert.deepEqual(parseGitHubUrl("https://github.com/acme/tool/pull/7"), {
			kind: "issue",
			owner: "acme",
			repo: "tool",
			number: 7,
			pull: true,
		});
		assert.equal(parseGitHubUrl("https://example.com/acme/tool"), null);
		assert.equal(parseGitHubUrl("https://github.com/acme"), null);
		assert.equal(parseGitHubUrl("not a url"), null);
	});
});

describe("fetchGitHub", () => {
	it("reads a repository: metadata, README and file tree, with the token header", async () => {
		await withFetch(
			(call) => {
				assert.equal(call.headers.get("authorization"), "Bearer test-token");
				const url = new URL(call.url);
				if (url.pathname === "/repos/acme/tool") {
					return json({
						description: "A tool for things",
						stargazers_count: 2,
						forks_count: 1,
						language: "TypeScript",
						default_branch: "main",
						license: { spdx_id: "MIT" },
						updated_at: "2026-01-02T00:00:00Z",
					});
				}
				if (url.pathname === "/repos/acme/tool/readme") return text("# Tool\n\nDoes things.");
				if (url.pathname === "/repos/acme/tool/git/trees/main") {
					return json({
						tree: [
							{ path: "README.md", type: "blob" },
							{ path: "src", type: "tree" },
							{ path: "src/index.ts", type: "blob" },
							{ path: "bin/run", type: "blob" },
						],
					});
				}
				throw new Error(`unexpected GitHub call ${call.url}`);
			},
			async () => {
				const repo = await fetchGitHub("https://github.com/acme/tool", { token: "test-token" });
				assert.equal(repo?.error, undefined);
				assert.equal(repo?.title, "acme/tool");
				const content = repo?.content ?? "";
				assert.match(content, /^# acme\/tool/);
				assert.match(content, /A tool for things/);
				assert.match(content, /2 stars · 1 forks · TypeScript · default branch main · updated 2026-01-02/);
				assert.match(content, /License: MIT/);
				assert.match(content, /## README\n\n# Tool\n\nDoes things\./);
				assert.match(content, /## Files \(3\)/);
				assert.match(content, /- src\/index\.ts/);
			},
		);
	});

	it("reads an issue with its body and comments", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				if (url.pathname === "/repos/acme/tool/issues/7") {
					return json({
						title: "It fails",
						state: "open",
						user: { login: "ann" },
						labels: [{ name: "bug" }],
						body: "Steps to reproduce",
						created_at: "2026-01-01T00:00:00Z",
						updated_at: "2026-01-02T00:00:00Z",
						html_url: "https://github.com/acme/tool/issues/7",
					});
				}
				if (url.pathname === "/repos/acme/tool/issues/7/comments") {
					return json([{ user: { login: "bob" }, created_at: "2026-01-03T00:00:00Z", body: "Confirmed." }]);
				}
				throw new Error(`unexpected GitHub call ${call.url}`);
			},
			async () => {
				const issue = await fetchGitHub("https://github.com/acme/tool/issues/7", { token: "test-token" });
				assert.equal(issue?.title, "acme/tool#7: It fails");
				const content = issue?.content ?? "";
				assert.match(content, /State: open · Author: ann/);
				assert.match(content, /Labels: bug/);
				assert.match(content, /## Description\n\nSteps to reproduce/);
				assert.match(content, /## Comments \(1\)/);
				assert.match(content, /### bob \(2026-01-03\)\n\nConfirmed\./);
			},
		);
	});

	it("reads a blob through raw.githubusercontent.com and lists a folder's entries", async () => {
		await withFetch(
			(call) => {
				const url = new URL(call.url);
				if (url.hostname === "raw.githubusercontent.com") {
					assert.equal(url.pathname, "/acme/tool/main/src/a.ts");
					return text("export const a = 1;\n");
				}
				if (url.pathname === "/repos/acme/tool/git/trees/main") {
					return json({
						tree: [
							{ path: "src/a.ts", type: "blob" },
							{ path: "src/lib/b.ts", type: "blob" },
							{ path: "src/lib/c.ts", type: "blob" },
						],
					});
				}
				throw new Error(`unexpected GitHub call ${call.url}`);
			},
			async () => {
				const blob = await fetchGitHub("https://github.com/acme/tool/blob/main/src/a.ts", { token: "test-token" });
				assert.equal(blob?.content, "export const a = 1;\n");
				assert.equal(blob?.title, "src/a.ts (acme/tool@main)");
				const tree = await fetchGitHub("https://github.com/acme/tool/tree/main/src/lib", { token: "test-token" });
				assert.match(tree?.content ?? "", /- src\/lib\/b\.ts/);
				assert.match(tree?.content ?? "", /- src\/lib\/c\.ts/);
				assert.equal((tree?.content ?? "").includes("- src/a.ts"), false);
			},
		);
	});

	it("explains a 404 with the token hint when the repository is private or missing", async () => {
		await withFetch(
			() => text('{"message":"Not Found"}', 404),
			async () => {
				const result = await fetchGitHub("https://github.com/acme/private-repo", { token: "test-token" });
				assert.match(result?.error ?? "", /GitHub returned 404 for acme\/private-repo/);
			},
		);
		assert.equal(await fetchGitHub("https://example.com/x/y"), null);
	});
});
