// A small MCP client over HTTP (the Streamable HTTP transport): initialize, notifications/initialized, tools/list and
// tools/call with JSON-RPC bodies, accepting JSON or SSE answers and an optional `mcp-session-id` header. Enough for the
// Z.AI and Baizhi web-search MCP servers without pulling in the MCP SDK.

import { netFetch } from "./net.ts";
import { errorMessage, withTimeout } from "./provider-kit.ts";

/** What a `tools/call` answers: the MCP result payload. */
export type McpToolResult = {
	content?: Array<{ type?: string; text?: string }>;
	structuredContent?: unknown;
	isError?: boolean;
};

type JsonRpcResponse = {
	jsonrpc?: string;
	id?: number | string | null;
	result?: unknown;
	error?: { code?: number; message?: string };
};

/** Reads a JSON-RPC answer from a JSON body or an SSE body's `data:` lines, picking the message with `id`. */
function readRpc(text: string, id: number): JsonRpcResponse | undefined {
	const candidates: JsonRpcResponse[] = [];
	const tryPush = (raw: string) => {
		try {
			const parsed = JSON.parse(raw) as unknown;
			if (Array.isArray(parsed)) {
				for (const item of parsed)
					if (typeof item === "object" && item !== null) candidates.push(item as JsonRpcResponse);
			} else if (typeof parsed === "object" && parsed !== null) {
				candidates.push(parsed as JsonRpcResponse);
			}
		} catch {
			// Not JSON; other lines may be.
		}
	};
	tryPush(text);
	if (candidates.length === 0) {
		for (const line of text.split("\n")) {
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (payload !== "") tryPush(payload);
		}
	}
	return (
		candidates.find((candidate) => candidate.id === id) ??
		candidates.find((candidate) => candidate.result !== undefined || candidate.error !== undefined)
	);
}

/** Calls one tool on an MCP server over HTTP. `tool` is a name, or candidate names tried in order via tools/list. */
export async function mcpCallTool(
	url: string,
	options: {
		apiKey: string;
		tool: string | readonly string[];
		args: Record<string, unknown>;
		signal?: AbortSignal;
		timeoutMs?: number;
		client: string;
	},
): Promise<McpToolResult> {
	const timeoutMs = options.timeoutMs ?? 60_000;
	const signal = withTimeout(timeoutMs, options.signal);
	const endpoint = new URL(url);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
		Authorization: `Bearer ${options.apiKey}`,
	};
	let sessionId: string | undefined;
	let nextId = 1;

	const post = async (body: Record<string, unknown>, id?: number): Promise<{ response: Response; text: string }> => {
		const response = await netFetch(endpoint, {
			method: "POST",
			headers: { ...headers, ...(sessionId === undefined ? {} : { "mcp-session-id": sessionId }) },
			body: JSON.stringify(body),
			redirect: "error",
			signal,
		});
		const session = response.headers.get("mcp-session-id");
		if (session !== null && session !== "") sessionId = session;
		const text = await response.text();
		if (!response.ok) throw new Error(`MCP HTTP ${response.status}: ${text.slice(0, 200)}`);
		if (id !== undefined) {
			const rpc = readRpc(text, id);
			if (rpc === undefined) throw new Error("MCP server returned no JSON-RPC answer");
			if (rpc.error !== undefined) {
				const message = typeof rpc.error.message === "string" ? rpc.error.message : "unknown error";
				throw new Error(`MCP error ${typeof rpc.error.code === "number" ? `${rpc.error.code} ` : ""}${message}`);
			}
			if (rpc.result !== undefined) return { response, text: JSON.stringify(rpc.result) };
		}
		return { response, text };
	};

	try {
		const initId = nextId++;
		await post(
			{
				jsonrpc: "2.0",
				id: initId,
				method: "initialize",
				params: {
					protocolVersion: "2025-03-26",
					capabilities: {},
					clientInfo: { name: options.client, version: "0.2.0" },
				},
			},
			initId,
		);
		// The initialized notification expects no answer (204 or an empty body).
		await post({ jsonrpc: "2.0", method: "notifications/initialized" });

		let toolName: string;
		if (typeof options.tool === "string") {
			toolName = options.tool;
		} else {
			const listId = nextId++;
			const listed = await post({ jsonrpc: "2.0", id: listId, method: "tools/list", params: {} }, listId);
			const parsed = JSON.parse(listed.text) as { tools?: Array<{ name?: unknown }> };
			const names = Array.isArray(parsed.tools)
				? parsed.tools.map((entry) => entry.name).filter((name): name is string => typeof name === "string")
				: [];
			const wanted = options.tool.find((candidate) => names.includes(candidate));
			if (wanted === undefined) throw new Error("MCP server did not list the web search tool");
			toolName = wanted;
		}

		const callId = nextId++;
		const called = await post(
			{ jsonrpc: "2.0", id: callId, method: "tools/call", params: { name: toolName, arguments: options.args } },
			callId,
		);
		const result = JSON.parse(called.text) as McpToolResult;
		if (result.isError === true) throw new Error("MCP search tool returned an error");
		return result;
	} finally {
		if (sessionId !== undefined) {
			await netFetch(endpoint, {
				method: "DELETE",
				headers: { ...headers, "mcp-session-id": sessionId },
				redirect: "error",
				signal: AbortSignal.timeout(1_500),
			})
				.then((response) => response.body?.cancel())
				.catch(() => undefined);
		}
	}
}

/** The first text content block of an MCP tool result, or its structured content as JSON when it has no text. */
export function mcpResultText(result: McpToolResult): string {
	const text = result.content?.find(
		(item) => item.type === "text" && typeof item.text === "string" && item.text.trim() !== "",
	)?.text;
	if (text !== undefined) return text;
	if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
	return "";
}

/** Keeps `errorMessage` imported for callers formatting MCP errors consistently. */
export { errorMessage };
