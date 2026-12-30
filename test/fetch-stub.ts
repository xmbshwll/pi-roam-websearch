// A stub for the global `fetch` in tests: answers by request URL, records every call, and restores the real fetch
// even when the test throws. No test touches the network.

export type FetchCall = { url: string; method: string; headers: Headers; body: string | undefined };

export type FetchHandler = (call: FetchCall) => Response | Promise<Response>;

/** Runs `fn` with `globalThis.fetch` replaced by `handler`; answers `fn`'s result and the calls the handler saw. */
export async function withFetch<T>(handler: FetchHandler, fn: (calls: FetchCall[]) => Promise<T>): Promise<T> {
	const original = globalThis.fetch;
	const calls: FetchCall[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		let body: string | undefined;
		if (typeof init?.body === "string") body = init.body;
		const call: FetchCall = { url, method, headers, body };
		calls.push(call);
		return handler(call);
	}) as typeof fetch;
	try {
		return await fn(calls);
	} finally {
		globalThis.fetch = original;
	}
}

/** A JSON response. */
export function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

/** A plain response with a status and optional headers. */
export function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(body, { status, headers });
}

/** No call at this URL: fails the test loudly instead of running a real request. */
export function unexpected(call: FetchCall): never {
	throw new Error(`unexpected fetch: ${call.method} ${call.url}`);
}
