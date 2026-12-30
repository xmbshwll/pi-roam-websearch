// Summary workflows for search (`workflow: "auto-summary"` or `"summary-review"`): a model-written synthesis of the
// results, from Gemini (API key or Google ADC) or OpenAI (API key) when one is configured, else a deterministic
// summary built from the snippets. `summary-review` sends the draft to the Web Search review pane (`curator.ts`).

import { DEFAULT_GEMINI_MODEL, geminiAnswerText, geminiGenerate } from "./gemini-api.ts";
import { fetchJson, isRecord, type SearchResult } from "./provider-kit.ts";

/** One query's answer as the summary takes it. */
export type SummaryQuery = {
	query: string;
	provider?: string;
	answer?: string;
	results: SearchResult[];
};

/** Which model wrote a summary (or that none was configured and the deterministic one was used). */
export type SummaryBy = "gemini" | "openai" | "deterministic";

/** The summary, who wrote it, and why a model was not used when it was not. */
export type SummaryResult = { summary: string; summaryBy: SummaryBy; note?: string };

/** What a summary call is configured with. */
export type SummaryOptions = {
	geminiKey?: string;
	openaiKey?: string;
	geminiAdc?: boolean;
	geminiGateway?: boolean;
	signal?: AbortSignal;
	model?: string;
};

function failureNote(label: string, error: unknown): string {
	return `${label} summary failed: ${error instanceof Error ? error.message : String(error)}`;
}

/** The deterministic summary: numbered results with short snippets per query, bounded. */
export function deterministicSummary(queries: readonly SummaryQuery[], maxChars = 3_000): string {
	const parts: string[] = [];
	let used = 0;
	let number = 0;
	for (const answer of queries) {
		const lines: string[] = [`Results for "${answer.query}":`];
		if (answer.answer !== undefined && answer.answer.trim() !== "") lines.push(answer.answer.trim().slice(0, 500));
		for (const result of answer.results.slice(0, 5)) {
			number++;
			const line = `${number}. ${result.title} (${result.url})${result.snippet === "" ? "" : ` — ${result.snippet.slice(0, 220)}`}`;
			lines.push(line);
		}
		const block = lines.join("\n");
		if (used + block.length > maxChars) break;
		parts.push(block);
		used += block.length;
	}
	return parts.join("\n\n") || "No results to summarise.";
}

/** The prompt given to a summary model: numbered sources with short snippets, asking for a cited synthesis. */
export function summaryPrompt(queries: readonly SummaryQuery[]): string {
	const lines: string[] = [
		"Write a concise, factual summary (at most 200 words) of the search results below, answering the queries.",
		"Cite the sources you rely on with their bracketed numbers, e.g. [1].",
		"Do not invent facts that are not in the results; if they do not answer the query, say so.",
		"",
	];
	let number = 0;
	for (const answer of queries) {
		lines.push(`Query: ${answer.query}`);
		if (answer.answer !== undefined && answer.answer.trim() !== "") {
			lines.push(`Provider answer: ${answer.answer.trim().slice(0, 1_200)}`);
		}
		for (const result of answer.results.slice(0, 8)) {
			number++;
			lines.push(`[${number}] ${result.title}`);
			lines.push(`    ${result.url}`);
			if (result.snippet !== "") lines.push(`    ${result.snippet.slice(0, 400)}`);
		}
		lines.push("");
	}
	return lines.join("\n");
}

function openaiResponseText(data: Record<string, unknown>): string {
	const output = Array.isArray(data.output) ? data.output : [];
	const parts: string[] = [];
	for (const item of output) {
		if (!isRecord(item) || item.type !== "message" || !Array.isArray(item.content)) continue;
		for (const part of item.content) {
			if (isRecord(part) && typeof part.text === "string" && part.text.trim() !== "") parts.push(part.text.trim());
		}
	}
	return parts.join("\n").trim();
}

/**
 * Summarises `queries` with the first usable model: Gemini (API key or ADC), else OpenAI (API key); when neither is
 * available or the call fails, the deterministic summary is returned with `note` saying why.
 */
export async function summarizeSearch(
	queries: readonly SummaryQuery[],
	options: SummaryOptions,
): Promise<SummaryResult> {
	const prompt = summaryPrompt(queries);
	const notes: string[] = [];
	if (options.geminiKey !== undefined || options.geminiAdc === true || options.geminiGateway === true) {
		try {
			const data = await geminiGenerate({
				...(options.geminiKey === undefined ? {} : { apiKey: options.geminiKey }),
				model: options.model ?? DEFAULT_GEMINI_MODEL,
				body: { contents: [{ role: "user", parts: [{ text: prompt }] }] },
				...(options.signal === undefined ? {} : { signal: options.signal }),
				label: "Gemini API",
				timeoutMs: 45_000,
			});
			const text = geminiAnswerText(data);
			if (text !== "") return { summary: text, summaryBy: "gemini" };
			notes.push("Gemini returned an empty summary");
		} catch (err) {
			if (options.signal?.aborted) throw err;
			notes.push(failureNote("Gemini", err));
		}
	}
	if (options.openaiKey !== undefined) {
		try {
			const { data } = await fetchJson(
				"https://api.openai.com/v1/responses",
				{
					method: "POST",
					headers: { Authorization: `Bearer ${options.openaiKey}`, "Content-Type": "application/json" },
					body: JSON.stringify({ model: "gpt-6-luna", input: prompt }),
				},
				{
					label: "OpenAI summary",
					timeoutMs: 45_000,
					...(options.signal === undefined ? {} : { signal: options.signal }),
					secret: options.openaiKey,
				},
			);
			const text = isRecord(data) ? openaiResponseText(data) : "";
			if (text !== "") return { summary: text, summaryBy: "openai" };
			notes.push("OpenAI returned an empty summary");
		} catch (err) {
			if (options.signal?.aborted) throw err;
			notes.push(failureNote("OpenAI", err));
		}
	}
	const why =
		notes.length > 0
			? notes.join("; ")
			: "no summary model key is configured (a Gemini API key or an OpenAI API key is used)";
	return { summary: deterministicSummary(queries), summaryBy: "deterministic", note: why };
}
