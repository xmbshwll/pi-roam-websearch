// Network settings applied to every request the plugin makes: a proxy URL and SSRF allow ranges (CIDRs exempt from
// the private-address guard, e.g. a TUN/fake-IP proxy's 198.18.0.0/15). The server facet configures this from its
// settings before each operation; other modules read it through `netFetch` and `netConfig`.
//
// Without a proxy, `netFetch` is the global `fetch`. With one, requests go through `curl` (present on macOS and Linux):
// the proxy URL is passed in the child's environment, never in argv, and curl's status, headers and body are wrapped
// back into a standard `Response`. (The `undici` package's ProxyAgent cannot be bundled into a Pi Roam facet.)

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type NetState = { proxy: string; allowRanges: readonly string[]; baseUrls: Readonly<Record<string, string>> };
const state: NetState = { proxy: "", allowRanges: [], baseUrls: {} };

/** Each provider's default base, which a `providerBaseUrls` entry may replace. */
export const PROVIDER_BASES: Readonly<Record<string, string>> = {
	exa: "https://api.exa.ai",
	"exa-mcp": "https://mcp.exa.ai",
	brave: "https://api.search.brave.com",
	tavily: "https://api.tavily.com",
	jina: "https://s.jina.ai",
	firecrawl: "https://api.firecrawl.dev",
	perplexity: "https://api.perplexity.ai",
	duckduckgo: "https://html.duckduckgo.com",
	openai: "https://api.openai.com",
	gemini: "https://generativelanguage.googleapis.com",
	xai: "https://api.x.ai",
	mistral: "https://api.mistral.ai",
	deepseek: "https://api.deepseek.com",
	ollama: "https://ollama.com",
	kagi: "https://kagi.com",
	bocha: "https://api.bochaai.com",
	valyu: "https://api.valyu.ai",
	you: "https://ydc-index.io",
	linkup: "https://api.linkup.so",
	parallel: "https://api.parallel.ai",
	anysearch: "https://api.anysearch.com",
	keenable: "https://api.keenable.ai",
	ceramic: "https://api.ceramic.ai",
	tinyfish: "https://api.search.tinyfish.ai",
	searchinfinity: "https://torchlight.byteintlapi.com",
	querit: "https://api.querit.ai",
	zai: "https://api.z.ai",
	baizhi: "https://agent-toolkit.app.baizhi.cloud",
	tabstack: "https://api.tabstack.ai",
	"parallel-mcp": "https://search.parallel.ai",
	github: "https://api.github.com",
	x: "https://x.com",
};

/** Rewrites a URL through a configured provider base URL when it starts with that provider's default base. */
export function rewriteUrl(url: string): string {
	const entries = Object.entries(state.baseUrls);
	if (entries.length === 0) return url;
	for (const [name, base] of entries) {
		const original = PROVIDER_BASES[name];
		if (original === undefined) continue;
		if (url === original || url.startsWith(`${original}/`) || url.startsWith(`${original}?`)) {
			return `${base.replace(/\/+$/, "")}${url.slice(original.length)}`;
		}
	}
	return url;
}

/** Whether a URL would go through the Cloudflare AI Gateway after rewriting (its Gemini auth differs). */
export function isCloudflareGatewayUrl(url: string): boolean {
	try {
		return new URL(rewriteUrl(url)).hostname.includes("gateway.ai.cloudflare.com");
	} catch {
		return false;
	}
}

/** Applies the settings: a blank proxy turns it off; blank ranges are ignored. */
export function configureNet(options: {
	proxy?: string;
	allowRanges?: readonly string[];
	baseUrls?: Readonly<Record<string, string>>;
}): void {
	if (options.proxy !== undefined) state.proxy = options.proxy.trim();
	if (options.allowRanges !== undefined) state.allowRanges = options.allowRanges;
	if (options.baseUrls !== undefined) state.baseUrls = options.baseUrls;
}

/** The settings in force for this process (the server passes them to the SSRF guard with each fetch). */
export function netConfig(): Readonly<NetState> {
	return { ...state };
}

/** Whether `value` is a proxy URL this plugin accepts: an http(s) URL with a host (or blank to turn it off). */
export function validProxyUrl(value: string): boolean {
	const trimmed = value.trim();
	if (trimmed === "") return true;
	try {
		const url = new URL(trimmed);
		return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
	} catch {
		return false;
	}
}

function headersOf(init?: RequestInit): Headers {
	return new Headers(init?.headers ?? undefined);
}

/**
 * A `fetch` that goes through the configured proxy, when one is set, else the global fetch. The proxied form buffers
 * the whole response (fine for the pages, JSON and provider answers this plugin reads) and honours `redirect: "manual"`.
 */
export async function netFetch(input: string | URL, init?: RequestInit): Promise<Response> {
	const raw = typeof input === "string" ? input : (input as URL).href;
	const url = rewriteUrl(raw);
	if (state.proxy === "") return fetch(url, init);
	return curlFetch(url, init, state.proxy);
}

function curlFetch(url: string, init: RequestInit | undefined, proxy: string): Response {
	const method = (init?.method ?? "GET").toUpperCase();
	const manual = init?.redirect === "manual";
	const dir = mkdtempSync(join(tmpdir(), "pi-roam-web-search-"));
	const headerFile = join(dir, "headers");
	const bodyOut = join(dir, "response");
	const bodyIn = join(dir, "request");
	try {
		const args = ["-sS", "--compressed", "-D", headerFile, "-o", bodyOut, "-X", method, "--max-time", "180"];
		if (manual) args.push("--max-redirs", "0");
		else args.push("-L", "--max-redirs", "10");
		const headers = headersOf(init);
		headers.delete("content-length");
		headers.delete("host");
		for (const [name, value] of headers) {
			if (/[\r\n]/.test(name + value)) continue;
			args.push("-H", `${name}: ${value}`);
		}
		if (init?.body !== undefined && init.body !== null && method !== "GET" && method !== "HEAD") {
			let bytes: Uint8Array;
			if (typeof init.body === "string") bytes = new TextEncoder().encode(init.body);
			else if (init.body instanceof ArrayBuffer) bytes = new Uint8Array(init.body);
			else if (ArrayBuffer.isView(init.body)) {
				bytes = new Uint8Array(init.body.buffer, init.body.byteOffset, init.body.byteLength);
			} else {
				throw new Error("The proxy transport supports only string and byte-array request bodies");
			}
			writeFileSync(bodyIn, bytes);
			args.push("--data-binary", `@${bodyIn}`);
		}
		args.push("-w", "%{http_code}", url);
		const result = spawnSync("curl", args, {
			encoding: "utf-8",
			maxBuffer: 2 * 1024 * 1024,
			timeout: 190_000,
			env: {
				...process.env,
				HTTP_PROXY: proxy,
				http_proxy: proxy,
				HTTPS_PROXY: proxy,
				https_proxy: proxy,
				NO_PROXY: "",
				no_proxy: "",
			},
		});
		if (result.error !== undefined) {
			throw new Error(`The proxy transport needs curl: ${result.error.message}`);
		}
		if (result.status !== 0) {
			throw new Error(`curl failed with code ${result.status}: ${(result.stderr ?? "").trim().slice(0, 200)}`);
		}
		const statusCode = Number.parseInt((result.stdout ?? "").trim(), 10);
		if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
			throw new Error("curl returned no HTTP status");
		}
		// The header dump can hold several blocks (redirects): the last one is the response that counts.
		let headerText = "";
		try {
			headerText = readFileSync(headerFile, "utf-8");
		} catch {
			// No headers (unlikely with -D): leave empty.
		}
		const blocks = headerText
			.replace(/\r\n?/g, "\n")
			.split(/\n\n+/)
			.filter((block) => block.trim() !== "");
		const last = blocks.at(-1) ?? "";
		const responseHeaders = new Headers();
		for (const line of last.split("\n").slice(1)) {
			const colon = line.indexOf(":");
			if (colon <= 0) continue;
			const name = line.slice(0, colon).trim();
			const value = line.slice(colon + 1).trim();
			if (name !== "" && !/^content-length$/i.test(name) && !/^content-encoding$/i.test(name)) {
				responseHeaders.append(name, value);
			}
		}
		let bytes: Uint8Array;
		try {
			bytes = new Uint8Array(readFileSync(bodyOut));
		} catch {
			bytes = new Uint8Array();
		}
		const nullBody =
			method === "HEAD" || statusCode === 204 || statusCode === 304 || (statusCode >= 100 && statusCode < 200);
		return new Response((nullBody ? null : bytes) as unknown as BodyInit, {
			status: statusCode,
			headers: responseHeaders,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
