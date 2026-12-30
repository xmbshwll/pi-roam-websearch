// What the `content` tool reads: full result lists and fetched pages kept by this session's worker, by responseId, so
// the model sees a bounded answer at first and can page through the rest. Kept in memory for the worker's life (it is
// lost when the session's worker restarts; a new search or fetch makes a new id). Bounded: the oldest responses go
// first past the entry or character limits.

import { randomBytes } from "node:crypto";

/** One stored part of a response: a query's results or one fetched URL. */
export type StoredItem = {
	kind: "query" | "url" | "claim";
	/** The query text or URL, to label matches and slices. */
	label: string;
	text: string;
	error?: string;
};

/** One stored response: what a search or fetch call returned, in full. */
export type StoredResponse = {
	responseId: string;
	kind: "search" | "fetch" | "source_check";
	items: StoredItem[];
};

/** How many responses one worker keeps. */
export const MAX_STORED_RESPONSES = 32;
/** How many characters one worker keeps in all stored responses. */
export const MAX_STORED_CHARS = 8_000_000;

/** The session worker's bounded store of responses, oldest evicted first. */
export class ResponseCache {
	readonly #entries = new Map<string, StoredResponse>();
	#chars = 0;

	/** Stores a response under a fresh id and answers the id. */
	put(kind: StoredResponse["kind"], items: StoredItem[]): string {
		let responseId = "";
		do {
			responseId = randomBytes(6).toString("base64url").replace(/[-_]/g, "x");
		} while (this.#entries.has(responseId));
		const entry: StoredResponse = { responseId, kind, items };
		this.#entries.set(responseId, entry);
		this.#chars += charsOf(entry);
		this.#evict();
		return responseId;
	}

	/** The response stored under `responseId`, if it is still kept. */
	get(responseId: string): StoredResponse | undefined {
		return this.#entries.get(responseId);
	}

	/** How many responses are kept (tests). */
	get size(): number {
		return this.#entries.size;
	}

	#evict(): void {
		while (this.#entries.size > 1 && (this.#entries.size > MAX_STORED_RESPONSES || this.#chars > MAX_STORED_CHARS)) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			const entry = this.#entries.get(oldest);
			this.#entries.delete(oldest);
			if (entry !== undefined) this.#chars -= charsOf(entry);
		}
	}
}

function charsOf(response: StoredResponse): number {
	let total = 0;
	for (const item of response.items) total += item.text.length;
	return total;
}
