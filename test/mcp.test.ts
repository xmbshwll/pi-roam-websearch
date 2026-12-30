// The standalone MCP server (mcp.ts): JSON-RPC over stdio answers initialize, tools/list (four tools), an unknown tool
// and a missing stored responseId, and refuses local paths unless PI_ROAM_MCP_ALLOW_LOCAL=1.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const MCP = fileURLToPath(new URL("../mcp.ts", import.meta.url));

function run(lines: object[]): Array<Record<string, unknown>> {
	const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", MCP], {
		input: `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
		encoding: "utf-8",
		timeout: 20_000,
	});
	assert.equal(result.status, 0, result.stderr);
	return (result.stdout ?? "")
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("the MCP server", () => {
	it("answers initialize and lists the four tools", () => {
		const responses = run([
			{ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
		]);
		const init = responses.find((response) => response.id === 1) as {
			result?: { protocolVersion?: string; serverInfo?: { name?: string }; capabilities?: { tools?: unknown } };
		};
		assert.equal(init.result?.protocolVersion, "2025-03-26");
		assert.equal(init.result?.serverInfo?.name, "pi-roam-web-search");
		assert.deepEqual(init.result?.capabilities, { tools: { listChanged: false } });
		const list = responses.find((response) => response.id === 2) as { result?: { tools?: { name: string }[] } };
		assert.deepEqual(
			list.result?.tools?.map((tool) => tool.name),
			["web_search", "fetch_content", "get_search_content", "source_check"],
		);
	});

	it("answers an unknown tool and a missing responseId as tool errors, and unknown methods as JSON-RPC errors", () => {
		const responses = run([
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope", arguments: {} } },
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "get_search_content", arguments: { responseId: "missing" } },
			},
			{ jsonrpc: "2.0", id: 4, method: "bogus/method" },
		]);
		const unknownTool = responses.find((response) => response.id === 1) as {
			result?: { isError?: boolean; content?: { text?: string }[] };
		};
		assert.equal(unknownTool.result?.isError, true);
		assert.match(unknownTool.result?.content?.[0]?.text ?? "", /Unknown tool: nope/);
		const missing = responses.find((response) => response.id === 3) as {
			result?: { isError?: boolean; content?: { text?: string }[] };
		};
		assert.equal(missing.result?.isError, true);
		assert.match(missing.result?.content?.[0]?.text ?? "", /No stored results for responseId "missing"/);
		const bogus = responses.find((response) => response.id === 4) as { error?: { code?: number } };
		assert.equal(bogus.error?.code, -32601);
	});

	it("refuses a local path through fetch_content unless PI_ROAM_MCP_ALLOW_LOCAL=1", () => {
		const responses = run([
			{
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "fetch_content", arguments: { url: "/etc/hosts" } },
			},
		]);
		const content = responses.find((response) => response.id === 1) as {
			result?: { structuredContent?: { urls?: { error?: string; content?: string }[] } };
		};
		assert.match(content.result?.structuredContent?.urls?.[0]?.error ?? "", /Work on This device/);
		assert.equal(content.result?.structuredContent?.urls?.[0]?.content, "");
	});
});
