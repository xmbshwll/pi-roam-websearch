// Searches through Pi's own sign-ins to model providers: OpenAI Codex (ChatGPT Plus/Pro's Responses endpoint with the
// hosted web_search tool) and Kimi Code (its coding search endpoint). Shaped after pi-web-access's `openai-search.ts`
// and `kimi-search.ts` (MIT, (c) Nico Bailon). Credentials come from the Pi's model providers (see provider-auth.ts)
// and are used only against these two official hosts; the bearer is never written to results or errors.

import { randomUUID } from "node:crypto";
import { netFetch } from "./net.ts";
import {
	domainFilters,
	errorMessage,
	isRecord,
	matchesDomainFilters,
	recencyPhrase,
	redact,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withTimeout,
} from "./provider-kit.ts";
import { parseResponsesSearch, responsesWebSearchTool } from "./provider-openai.ts";

const CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const KIMI_SEARCH_URL = "https://api.kimi.com/coding/v1/search";
const CODEX_TIMEOUT_MS = 90_000;
const KIMI_TIMEOUT_MS = 30_000;
const TERMINAL_RESPONSE_EVENTS = new Set([
	"response.failed",
	"response.incomplete",
	"response.done",
	"response.completed",
]);
/** The OpenAI Codex model for web search when neither the call nor the provider's list names one. */
export const DEFAULT_OPENAI_CODEX_SEARCH_MODEL = "gpt-5.6-luna";

/** The Pi model provider types a web search provider can use: ChatGPT Codex and Kimi Code. */
export const PI_SEARCH_PROVIDER_TYPES = ["openai-codex", "kimi-coding"] as const;

/** A Pi model provider type usable for web search (see `PI_SEARCH_PROVIDER_TYPES`). */
export type PiSearchProviderType = (typeof PI_SEARCH_PROVIDER_TYPES)[number];

/** How each Pi sign-in provider is named in errors. */
export const PI_SEARCH_PROVIDER_LABELS: Record<PiSearchProviderType, string> = {
	"openai-codex": "OpenAI Codex",
	"kimi-coding": "Kimi Code",
};

/** Whether `value` is one of the Pi model provider types usable for search. */
export function isPiSearchProviderType(value: string): value is PiSearchProviderType {
	return (PI_SEARCH_PROVIDER_TYPES as readonly string[]).includes(value);
}

/** What a Pi sign-in gives one search: its bearer token, extra provider headers and the model to ask. */
export type PiSearchCredential = {
	apiKey: string;
	headers?: Readonly<Record<string, string>>;
	model?: string;
};

function decodeJwtPayload(token: string): Record<string, unknown> | null {
	const parts = token.split(".");
	const payloadPart = parts[1];
	if (parts.length !== 3 || !payloadPart) return null;
	try {
		const padded = payloadPart
			.replace(/-/g, "+")
			.replace(/_/g, "/")
			.padEnd(Math.ceil(payloadPart.length / 4) * 4, "=");
		const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as unknown;
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** The ChatGPT account id in a Codex access token's JWT claims (`https://api.openai.com/auth`), when present. */
export function codexAccountId(token: string): string | undefined {
	const payload = decodeJwtPayload(token);
	const auth = payload?.["https://api.openai.com/auth"];
	if (!isRecord(auth)) return undefined;
	const id = auth.chatgpt_account_id;
	return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
}

/** The instruction text for the hosted web_search: use the results, cite them, and how to weigh recency and domains. */
function codexInstruction(options: SearchOptions): string {
	const lines = [
		"Search the web and answer using only what the web results say.",
		"Cite your sources inline.",
		`Today's date is ${new Date().toISOString().slice(0, 10)} (UTC).`,
	];
	if (options.recencyFilter) lines.push(`Prefer sources from ${recencyPhrase(options.recencyFilter)}.`);
	lines.push(`Prefer around ${Math.min(options.numResults, 20)} distinct sources.`);
	const filters = domainFilters(options.domainFilter);
	if (filters.allowed.length > 0) lines.push(`Only use sources from: ${filters.allowed.join(", ")}.`);
	if (filters.blocked.length > 0) lines.push(`Do not use sources from: ${filters.blocked.join(", ")}.`);
	return lines.join(" ");
}

function isWebSearchCall(value: unknown): boolean {
	return isRecord(value) && value.type === "web_search_call";
}

function stringValue(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function apiErrorDetail(status: number, body: string, secret: string): string {
	return `${status}: ${redact(body, secret).replace(/\s+/g, " ").trim().slice(0, 300)}`;
}

async function responseError(label: string, response: Response, secret: string): Promise<Error> {
	const body = await response.text().catch(() => "");
	return new Error(`${label} error ${apiErrorDetail(response.status, body, secret)}`);
}

/** The body of a Codex Responses request with the hosted `web_search` tool. */
export function codexSearchBody(query: string, options: SearchOptions, model: string): Record<string, unknown> {
	return {
		model,
		instructions: codexInstruction(options),
		input: [{ role: "user", content: [{ type: "input_text", text: query }] }],
		tools: [responsesWebSearchTool(options)],
		include: ["web_search_call.action.sources"],
		store: false,
		stream: true,
		tool_choice: "required",
		parallel_tool_calls: true,
	};
}

type CodexPayload = { payload: Record<string, unknown>; webSearchCallSeen: boolean };

/**
 * Parses a Codex Responses answer: either a JSON body or the response stream's `data:` lines. A terminal `error` or
 * `response.failed` event becomes an error; output items and the completed response make the final payload.
 */
function parseCodexJson(text: string): CodexPayload {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`OpenAI Codex returned invalid JSON: ${errorMessage(error)}`);
	}
	let payload: Record<string, unknown>;
	if (Array.isArray(parsed)) payload = { output: parsed };
	else if (isRecord(parsed)) payload = parsed;
	else payload = { output: [] };
	const output = Array.isArray(payload.output) ? payload.output : [];
	return { payload, webSearchCallSeen: output.some(isWebSearchCall) };
}

export function parseCodexResponse(text: string): CodexPayload {
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) return parseCodexJson(trimmed);
	const outputItems: unknown[] = [];
	let completed: Record<string, unknown> | undefined;
	let webSearchCallSeen = false;
	let streamError: { code?: unknown; type?: unknown; message?: unknown } | undefined;
	for (const line of text.split("\n")) {
		if (!line.startsWith("data: ")) continue;
		const data = line.slice(6).trim();
		if (data === "" || data === "[DONE]") continue;
		let event: Record<string, unknown>;
		try {
			const parsed = JSON.parse(data) as unknown;
			if (!isRecord(parsed)) continue;
			event = parsed;
		} catch {
			continue;
		}
		const type = stringValue(event.type);
		if (type === "error") {
			const error = event.error;
			if (isRecord(error)) {
				streamError ??= { code: error.code, type: error.type, message: error.message };
			} else {
				const message = typeof error === "string" ? error : stringValue(event.message);
				streamError ??= { code: event.code, message };
			}
		}
		if (type?.startsWith("response.web_search_call")) webSearchCallSeen = true;
		if (type === "response.output_item.done" && event.item !== undefined) {
			outputItems.push(event.item);
			if (isWebSearchCall(event.item)) webSearchCallSeen = true;
		}
		if (type !== undefined && TERMINAL_RESPONSE_EVENTS.has(type) && isRecord(event.response)) {
			completed = event.response;
			if (isRecord(completed.error)) {
				streamError ??= {
					code: completed.error.code,
					type: completed.error.type,
					message: completed.error.message,
				};
			}
			if (type === "response.failed" && streamError === undefined) {
				streamError = { message: "the response stream failed with no error payload" };
			}
		}
	}
	if (streamError !== undefined) {
		const message =
			typeof streamError.message === "string" && streamError.message.trim() !== ""
				? streamError.message
				: "the response stream failed";
		const detail = [streamError.type, streamError.code].filter((part) => typeof part === "string").join("/");
		throw new Error(`OpenAI Codex stream error${detail === "" ? "" : ` (${detail})`}: ${message}`);
	}
	if (completed !== undefined) {
		const output = Array.isArray(completed.output) ? completed.output : [];
		const payload = output.length > 0 ? completed : { ...completed, output: outputItems };
		return { payload, webSearchCallSeen: webSearchCallSeen || output.some(isWebSearchCall) };
	}
	if (outputItems.length > 0) return { payload: { output: outputItems }, webSearchCallSeen };
	throw new Error("OpenAI Codex returned no parseable response output");
}

/** The provider's extra headers with this credential's bearer and JSON content type, plus `extra`. */
function requestHeaders(
	credential: PiSearchCredential,
	extra: Readonly<Record<string, string>>,
): Record<string, string> {
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(credential.headers ?? {})) {
		const lower = name.toLowerCase();
		if (lower === "authorization" || lower === "content-type" || lower === "host" || lower === "content-length")
			continue;
		headers[name] = value;
	}
	return {
		...headers,
		Authorization: `Bearer ${credential.apiKey}`,
		"Content-Type": "application/json",
		...extra,
	};
}

/** Searches with OpenAI Codex through a Pi sign-in (ChatGPT Plus/Pro): the model's cited answer and sources. */
export async function searchOpenAICodex(
	query: string,
	options: SearchOptions,
	credential: PiSearchCredential,
	modelOverride?: string,
): Promise<SearchResponse> {
	const model = modelOverride ?? credential.model ?? DEFAULT_OPENAI_CODEX_SEARCH_MODEL;
	const headers = requestHeaders(credential, {
		Accept: "text/event-stream, application/json",
		"OpenAI-Beta": "responses=experimental",
		originator: "codex_cli_rs",
		session_id: randomUUID(),
	});
	const accountId = codexAccountId(credential.apiKey);
	if (accountId !== undefined) headers["chatgpt-account-id"] = accountId;
	const response = await netFetch(CODEX_RESPONSES_URL, {
		method: "POST",
		headers,
		body: JSON.stringify(codexSearchBody(query, options, model)),
		signal: withTimeout(CODEX_TIMEOUT_MS, options.signal),
	});
	if (!response.ok) throw await responseError("OpenAI Codex search API", response, credential.apiKey);
	const parsed = parseCodexResponse(await response.text());
	const { answer, results: found } = parseResponsesSearch(parsed.payload, options.numResults);
	const results = found.slice(0, options.numResults);
	if (results.length === 0 && answer.trim() === "") {
		throw new Error(
			parsed.webSearchCallSeen
				? "OpenAI Codex web_search returned no answer or sources"
				: "OpenAI Codex web_search returned no web_search_call",
		);
	}
	return { ...(answer.trim() === "" ? {} : { answer }), results };
}

/** Searches with Kimi Code through a Pi sign-in: its addon search endpoint (results only, no answer text). */
export async function searchKimiCoding(
	query: string,
	options: SearchOptions,
	credential: PiSearchCredential,
): Promise<SearchResponse> {
	const headers = requestHeaders(credential, {
		Accept: "application/json",
		"X-Msh-Tool-Call-Id": randomUUID(),
	});
	const response = await netFetch(KIMI_SEARCH_URL, {
		method: "POST",
		headers,
		body: JSON.stringify({ text_query: query }),
		signal: withTimeout(KIMI_TIMEOUT_MS, options.signal),
	});
	if (!response.ok) throw await responseError("Kimi Code search API", response, credential.apiKey);
	let parsed: unknown;
	try {
		parsed = await response.json();
	} catch (error) {
		throw new Error(`Kimi Code search API returned invalid JSON: ${errorMessage(error)}`);
	}
	return { results: parseKimiResults(parsed, options) };
}

/** Reads Kimi Code's search response into results, filtered by domains and capped to the call's count. */
function parseKimiResults(parsed: unknown, options: SearchOptions): SearchResult[] {
	const entries = isRecord(parsed) && Array.isArray(parsed.search_results) ? parsed.search_results : undefined;
	if (entries === undefined)
		throw new Error("Kimi Code search API returned an invalid response: search_results must be an array");
	const filters = domainFilters(options.domainFilter);
	const results: SearchResult[] = [];
	for (const entry of entries) {
		if (!isRecord(entry) || typeof entry.url !== "string") continue;
		let url: URL;
		try {
			url = new URL(entry.url.trim());
		} catch {
			continue;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") continue;
		if (!matchesDomainFilters(url.href, filters)) continue;
		const title = typeof entry.title === "string" && entry.title.trim() !== "" ? entry.title.trim() : url.href;
		results.push({ title, url: url.href, snippet: typeof entry.snippet === "string" ? entry.snippet : "" });
		if (results.length >= options.numResults) break;
	}
	if (results.length === 0) throw new Error("Kimi Code search API returned no results");
	return results;
}
