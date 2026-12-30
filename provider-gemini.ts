// Gemini API search with Google Search grounding (`tools: [{ google_search: {} }]`), with a Gemini API key from
// Settings. The answer is Gemini's grounded summary; the sources are its grounding chunks, whose redirect URLs
// (`vertexaisearch.cloud.google.com/grounding-api-redirect`) are resolved to the pages they lead to. Shaped after
// pi-web-access's `gemini-search.ts` (MIT, (c) Nico Bailon).

import { geminiAnswerText, geminiGenerate, geminiGrounding } from "./gemini-api.ts";
import { netFetch } from "./net.ts";
import {
	domainFilters,
	isRecord,
	recencyPhrase,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
	withSiteTerms,
	withTimeout,
} from "./provider-kit.ts";

/** Resolves a grounding redirect to its target with one HEAD request; the redirect itself when that fails. */
async function resolveRedirect(url: string, signal?: AbortSignal): Promise<string> {
	if (!url.includes("vertexaisearch.cloud.google.com/grounding-api-redirect")) return url;
	try {
		const response = await netFetch(url, {
			method: "HEAD",
			redirect: "manual",
			signal: withTimeout(5_000, signal),
		});
		return response.headers.get("location") ?? url;
	} catch {
		return url;
	}
}

/** Searches through Gemini's Google Search grounding; the answer is `answer` and the cited pages are `results`. */
export async function searchGemini(
	query: string,
	options: SearchOptions,
	apiKey: string | undefined,
	model?: string,
): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	let prompt = withSiteTerms(query, filters);
	if (options.recencyFilter) prompt = `${prompt} (prefer sources from ${recencyPhrase(options.recencyFilter)})`;
	const data = await geminiGenerate({
		...(apiKey === undefined ? {} : { apiKey }),
		...(model === undefined ? {} : { model }),
		body: {
			contents: [{ role: "user", parts: [{ text: prompt }] }],
			tools: [{ google_search: {} }],
		},
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
	const answer = geminiAnswerText(data);
	const metadata = geminiGrounding(data);
	const chunks = metadata !== undefined && Array.isArray(metadata.groundingChunks) ? metadata.groundingChunks : [];
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const chunk of chunks) {
		if (!isRecord(chunk) || !isRecord(chunk.web)) continue;
		const title = typeof chunk.web.title === "string" ? chunk.web.title.trim() : "";
		const raw = typeof chunk.web.uri === "string" ? chunk.web.uri : "";
		if (raw === "") continue;
		const url = await resolveRedirect(raw, options.signal);
		if (seen.has(url)) continue;
		seen.add(url);
		results.push({ title: title || url, url, snippet: "" });
		if (results.length >= options.numResults) break;
	}
	if (answer === "" && results.length === 0) throw new Error("Gemini API returned no answer or sources");
	return { ...(answer === "" ? {} : { answer }), results };
}
