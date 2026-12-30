// Custom search providers defined in Settings as JSON: a URL, optional method, headers and JSON body with `{query}` and
// `{count}` placeholders, the dot path of the results array and the field names of title, url and snippet. For an API
// that needs a key, `apiKeyEnv` names an environment variable of the server (its value is sent as `Authorization:
// Bearer <key>`), so the key itself stays out of the settings JSON. Shaped after pi-web-access's `custom-search.ts`
// (MIT, (c) Nico Bailon) with a smaller, documented schema.

import {
	domainFilters,
	fetchJson,
	isRecord,
	matchesDomainFilters,
	type SearchOptions,
	type SearchResponse,
	type SearchResult,
} from "./provider-kit.ts";

/** One custom provider's configuration. */
export type CustomSearchConfig = {
	url: string;
	method?: "GET" | "POST";
	headers?: Readonly<Record<string, string>>;
	body?: unknown;
	results: string;
	fields: { title: string; url: string; snippet?: string };
	apiKeyEnv?: string;
};

/** Reads a dot path (`data.results`, `result.items.0.url`) into a value; undefined when any step is missing. */
export function readPath(value: unknown, path: string): unknown {
	let current: unknown = value;
	for (const part of path.split(".").filter((piece) => piece !== "")) {
		if (Array.isArray(current)) {
			const index = Number(part);
			if (!Number.isInteger(index) || index < 0) return undefined;
			current = current[index];
		} else if (isRecord(current)) {
			current = current[part];
		} else {
			return undefined;
		}
	}
	return current;
}

/** Parses and validates the `customSearchProviders` settings JSON; empty text means none. */
export function parseCustomSearchConfigs(text: string): Record<string, CustomSearchConfig> {
	const trimmed = text.trim();
	if (trimmed === "") return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch (err) {
		throw new Error(`customSearchProviders is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!isRecord(parsed)) throw new Error("customSearchProviders must be a JSON object of name → provider");
	const reserved = new Set([
		"auto",
		"all",
		"exa",
		"brave",
		"tavily",
		"searxng",
		"perplexity",
		"jina",
		"firecrawl",
		"duckduckgo",
		"openai",
		"gemini",
		"xai",
		"mistral",
		"deepseek",
		"ollama",
		"kagi",
		"bocha",
		"valyu",
		"you",
		"linkup",
		"parallel",
		"anysearch",
		"keenable",
		"ceramic",
		"tinyfish",
		"searchinfinity",
		"querit",
	]);
	const out: Record<string, CustomSearchConfig> = {};
	for (const [name, raw] of Object.entries(parsed)) {
		if (reserved.has(name)) throw new Error(`customSearchProviders: "${name}" is a built-in provider's name`);
		if (!isRecord(raw)) throw new Error(`customSearchProviders.${name} must be an object`);
		const url = typeof raw.url === "string" && raw.url.trim() !== "" ? raw.url.trim() : undefined;
		if (url === undefined) throw new Error(`customSearchProviders.${name}.url must be a non-empty URL string`);
		const method = raw.method ?? (raw.body === undefined ? "GET" : "POST");
		if (method !== "GET" && method !== "POST")
			throw new Error(`customSearchProviders.${name}.method must be "GET" or "POST"`);
		const headers: Record<string, string> = {};
		if (raw.headers !== undefined) {
			if (!isRecord(raw.headers))
				throw new Error(`customSearchProviders.${name}.headers must be an object of strings`);
			for (const [key, value] of Object.entries(raw.headers)) {
				if (typeof value !== "string")
					throw new Error(`customSearchProviders.${name}.headers.${key} must be a string`);
				headers[key] = value;
			}
		}
		const results = typeof raw.results === "string" ? raw.results : "";
		if (results.trim() === "")
			throw new Error(`customSearchProviders.${name}.results must be the dot path of the results array`);
		const fields = raw.fields;
		if (!isRecord(fields) || typeof fields.title !== "string" || typeof fields.url !== "string") {
			throw new Error(`customSearchProviders.${name}.fields needs title and url field names`);
		}
		if (fields.snippet !== undefined && typeof fields.snippet !== "string") {
			throw new Error(`customSearchProviders.${name}.fields.snippet must be a string`);
		}
		if (raw.apiKeyEnv !== undefined && typeof raw.apiKeyEnv !== "string") {
			throw new Error(`customSearchProviders.${name}.apiKeyEnv must be an environment variable's name`);
		}
		out[name] = {
			url,
			method,
			...(Object.keys(headers).length > 0 ? { headers } : {}),
			...(raw.body === undefined ? {} : { body: raw.body }),
			results: results.trim(),
			fields: {
				title: fields.title,
				url: fields.url,
				...(fields.snippet === undefined ? {} : { snippet: fields.snippet }),
			},
			...(raw.apiKeyEnv === undefined || raw.apiKeyEnv === "" ? {} : { apiKeyEnv: raw.apiKeyEnv }),
		};
	}
	return out;
}

/** Replaces `{query}` and `{count}` in strings, recursively in objects and arrays. */
function substitute(value: unknown, query: string, count: number, encodeQuery: boolean): unknown {
	if (typeof value === "string") {
		const q = encodeQuery ? encodeURIComponent(query) : query;
		return value.replaceAll("{query}", q).replaceAll("{count}", String(count));
	}
	if (Array.isArray(value)) return value.map((item) => substitute(item, query, count, encodeQuery));
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) out[key] = substitute(item, query, count, encodeQuery);
		return out;
	}
	return value;
}

/** Searches a custom provider defined in Settings. */
export async function searchCustom(
	name: string,
	config: CustomSearchConfig,
	query: string,
	options: SearchOptions,
): Promise<SearchResponse> {
	const filters = domainFilters(options.domainFilter);
	const count =
		filters.allowed.length > 0 || filters.blocked.length > 0
			? Math.min(20, options.numResults + 5)
			: options.numResults;
	const url = config.url.replaceAll("{query}", encodeURIComponent(query)).replaceAll("{count}", String(count));
	const headers: Record<string, string> = {
		Accept: "application/json",
		...(substitute(config.headers ?? {}, query, count, false) as Record<string, string>),
	};
	// An API key comes from the server's environment by name, never from the settings JSON.
	if (config.apiKeyEnv !== undefined) {
		const key = process.env[config.apiKeyEnv];
		if (key === undefined || key === "")
			throw new Error(`${name} needs the environment variable ${config.apiKeyEnv} on the server`);
		headers.Authorization = `Bearer ${key}`;
	}
	const method = config.method ?? (config.body === undefined ? "GET" : "POST");
	const init: RequestInit = { method, headers };
	if (config.body !== undefined) {
		headers["Content-Type"] = "application/json";
		init.body = JSON.stringify(substitute(config.body, query, count, false));
	}
	const { data } = await fetchJson(url, init, { label: name, timeoutMs: 60_000, signal: options.signal });
	const entries = readPath(data, config.results);
	if (entries !== undefined && entries !== null && !Array.isArray(entries)) {
		throw new Error(`${name} returned an unexpected response: "${config.results}" is not an array`);
	}
	const results: SearchResult[] = [];
	for (const entry of Array.isArray(entries) ? entries : []) {
		const title = readPath(entry, config.fields.title);
		const link = readPath(entry, config.fields.url);
		if (typeof title !== "string" || title.trim() === "" || typeof link !== "string") continue;
		const resultUrl = link.trim();
		if (!/^https?:\/\//i.test(resultUrl) || !matchesDomainFilters(resultUrl, filters)) continue;
		const snippet = config.fields.snippet === undefined ? "" : readPath(entry, config.fields.snippet);
		results.push({
			title: title.trim(),
			url: resultUrl,
			snippet: typeof snippet === "string" ? snippet.replace(/\s+/g, " ").trim().slice(0, 800) : "",
		});
		if (results.length >= options.numResults) break;
	}
	return { results };
}
