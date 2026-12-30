// The Gemini API (generativelanguage.googleapis.com) with an API key from Settings: `generateContent` for Google
// Search-grounded answers (the gemini search provider) and for asking about a YouTube video (`fileData.fileUri`).
// Shaped after pi-web-access's `gemini-api.ts` and `gemini-search.ts` (MIT, (c) Nico Bailon); the Pi sign-in/ADC and
// gateway paths are not carried: a Gemini API key in Settings is what authenticates here.

import { adcAccessToken } from "./gemini-adc.ts";
import { isCloudflareGatewayUrl, netFetch } from "./net.ts";
import { fetchJson, isRecord } from "./provider-kit.ts";

/** The Gemini model used when a call names none. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.6-flash";
const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const GEMINI_TIMEOUT_MS = 120_000;

/** `{ signal }` when a signal is given, else nothing (for spreading into request options). */
function signalOption(signal: AbortSignal | undefined): { signal?: AbortSignal } {
	return signal === undefined ? {} : { signal };
}

/** One part of a `generateContent` request. */
export type GeminiPart = { text?: string; fileData?: { fileUri: string; mimeType?: string } };

/**
 * Calls `models/<model>:generateContent` with the API key and answers the parsed JSON body. `label` names the caller in
 * errors (the key is redacted from every message).
 */
export async function geminiGenerate(options: {
	apiKey?: string;
	model?: string;
	body: Record<string, unknown>;
	signal?: AbortSignal;
	timeoutMs?: number;
	label?: string;
}): Promise<Record<string, unknown>> {
	const model = options.model ?? DEFAULT_GEMINI_MODEL;
	const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;
	const auth = await geminiAuthHeaders(options.apiKey, url);
	const { data } = await fetchJson(
		url,
		{
			method: "POST",
			headers: { "Content-Type": "application/json", ...auth },
			body: JSON.stringify(options.body),
		},
		{
			label: options.label ?? "Gemini API",
			timeoutMs: options.timeoutMs ?? GEMINI_TIMEOUT_MS,
			...signalOption(options.signal),
			...(options.apiKey === undefined ? {} : { secret: options.apiKey }),
		},
	);
	if (!isRecord(data)) throw new Error("Gemini API returned an unexpected response");
	return data;
}

function firstCandidate(data: Record<string, unknown>): Record<string, unknown> | undefined {
	const candidates = Array.isArray(data.candidates) ? data.candidates : [];
	return isRecord(candidates[0]) ? candidates[0] : undefined;
}

/** The text of a `generateContent` answer: the first candidate's text parts joined. */
export function geminiAnswerText(data: Record<string, unknown>): string {
	const content = firstCandidate(data)?.content;
	const parts = isRecord(content) && Array.isArray(content.parts) ? content.parts : [];
	return parts
		.filter((part): part is { text: string } => isRecord(part) && typeof part.text === "string" && part.text !== "")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

/** The first candidate's grounding metadata (Google Search sources), if the answer carries one. */
export function geminiGrounding(data: Record<string, unknown>): Record<string, unknown> | undefined {
	const metadata = firstCandidate(data)?.groundingMetadata;
	return isRecord(metadata) ? metadata : undefined;
}

let gatewayToken: string | undefined;

/** Sets Cloudflare AI Gateway's auth token (the Cloudflare API token) for Gemini calls through such a gateway. */
export function configureGeminiGateway(token: string | undefined): void {
	gatewayToken = token !== undefined && token !== "" ? token : undefined;
}

/** Whether Gemini API calls can authenticate: an API key, Google ADC credentials, or a Cloudflare AI Gateway token. */
export function hasGeminiGateway(): boolean {
	return gatewayToken !== undefined;
}

/** Whether Gemini calls can authenticate from these credentials (an API key, ADC, or a gateway token). */
export function hasGeminiAccess(options: {
	geminiKey?: string;
	geminiAdc?: boolean;
	geminiGateway?: boolean;
}): boolean {
	return options.geminiKey !== undefined || options.geminiAdc === true || options.geminiGateway === true;
}

/** The auth header for Gemini API requests: Cloudflare gateway token for a gateway URL, else the API key, else ADC. */
export async function geminiAuthHeaders(
	apiKey?: string,
	url = "https://generativelanguage.googleapis.com",
): Promise<Record<string, string>> {
	if (isCloudflareGatewayUrl(url) && gatewayToken !== undefined)
		return { "cf-aig-authorization": `Bearer ${gatewayToken}` };
	if (apiKey !== undefined && apiKey !== "") return { "x-goog-api-key": apiKey };
	const token = await adcAccessToken();
	if (token === undefined) {
		throw new Error(
			"Gemini API is not configured: add a Gemini API key in Settings → Web Search, or sign in with gcloud application-default credentials",
		);
	}
	return { Authorization: `Bearer ${token}` };
}

/** Polls a Gemini Files API file until it is ACTIVE (video processing can take a few seconds). */
async function waitForGeminiFile(
	fileName: string,
	auth: Record<string, string>,
	initialState: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	let state = initialState;
	for (let attempt = 0; attempt < 60 && state !== "ACTIVE"; attempt++) {
		if (state === "FAILED") throw new Error("Gemini could not process the uploaded video");
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		const checked = await netFetch(`https://generativelanguage.googleapis.com/v1beta/${fileName}`, {
			headers: auth,
			...signalOption(signal),
		});
		if (!checked.ok) throw new Error(`Gemini file status error ${checked.status}`);
		const json = (await checked.json()) as { state?: string };
		state = json.state ?? state;
	}
	if (state !== "ACTIVE") throw new Error("Gemini file did not become active in time");
}

/**
 * Uploads a local file to the Gemini Files API (resumable upload), waits for it to become ACTIVE and answers its file
 * URI and name. Used to ask Gemini about a local video. `apiKey` may be omitted when ADC credentials exist.
 */
export async function uploadGeminiFile(
	options: { apiKey?: string; data: Uint8Array; mimeType: string; displayName: string },
	context: { signal?: AbortSignal } = {},
): Promise<{ uri: string; name: string; mimeType: string }> {
	const auth = await geminiAuthHeaders(
		options.apiKey,
		"https://generativelanguage.googleapis.com/upload/v1beta/files",
	);
	const signal = context.signal;
	const start = await netFetch("https://generativelanguage.googleapis.com/upload/v1beta/files", {
		method: "POST",
		headers: {
			...auth,
			"X-Goog-Upload-Protocol": "resumable",
			"X-Goog-Upload-Command": "start",
			"X-Goog-Upload-Header-Content-Length": String(options.data.byteLength),
			"X-Goog-Upload-Header-Content-Type": options.mimeType,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ file: { display_name: options.displayName } }),
		...signalOption(signal),
	});
	if (!start.ok)
		throw new Error(`Gemini file upload start error ${start.status}: ${(await start.text()).slice(0, 200)}`);
	const uploadUrl = start.headers.get("x-goog-upload-url");
	if (uploadUrl === null || uploadUrl === "") throw new Error("Gemini file upload returned no upload URL");
	await start.body?.cancel().catch(() => undefined);
	const uploaded = await netFetch(uploadUrl, {
		method: "POST",
		headers: {
			"X-Goog-Upload-Offset": "0",
			"X-Goog-Upload-Command": "upload, finalize",
			"Content-Type": options.mimeType,
		},
		body: Buffer.from(options.data),
		...signalOption(signal),
	});
	const uploadedBody = await uploaded.text();
	if (!uploaded.ok) throw new Error(`Gemini file upload error ${uploaded.status}: ${uploadedBody.slice(0, 200)}`);
	const uploadedJson = JSON.parse(uploadedBody) as { file?: { name?: string; uri?: string; state?: string } };
	const uploadedFile = uploadedJson.file;
	if (uploadedFile?.uri === undefined || uploadedFile.name === undefined)
		throw new Error("Gemini file upload returned no file URI");
	const fileUri = uploadedFile.uri;
	const fileName = uploadedFile.name;
	await waitForGeminiFile(fileName, auth, uploadedFile.state, signal);
	return { uri: fileUri, name: fileName, mimeType: options.mimeType };
}
