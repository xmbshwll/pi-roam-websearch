// The curator's server side: the per-session draft store's lifecycle (begin, person-added queries, selection, summary
// edits and regeneration, submit, cancel, expiry, dismiss), and runCuratorReview's waiting loop that runs added
// queries and summaries while it waits and maps the person's approval or cancellation to what the search tool returns.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, type Reference, type SessionId } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { CuratorStore } from "../contract.server.ts";
import { CuratorSession, type CuratorSnapshot, WebSearchToolsKind } from "../contract.ts";
import { type CuratorReviewDeps, runCuratorReview } from "../curator.ts";
import { webSearchPlugin } from "../plugin.ts";
import webSearchServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SESSION = "01a299b3-cf19-71b8-875f-50a5370cd432" as SessionId;

let n: KindServer<typeof WebSearchToolsKind>;
beforeEach(async () => {
	n = await kindServer(
		{ name: webSearchPlugin.name, root: ROOT, server: webSearchServer },
		WebSearchToolsKind,
		context,
	);
});
afterEach(() => n.close());

async function store() {
	return n.host.get(CuratorStore, { session: SESSION }, context);
}

function wait(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function untilDraft(
	ref: Reference<typeof CuratorStore>,
	predicate: (draft: NonNullable<CuratorSnapshot["draft"]>) => boolean,
): Promise<NonNullable<CuratorSnapshot["draft"]>> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const snapshot = await ref.snapshot({}, context);
		if (snapshot.draft !== null && predicate(snapshot.draft)) return snapshot.draft;
		await wait(10);
	}
	throw new Error("timed out waiting for the curator draft");
}

describe("the curator store", () => {
	it("keeps finished reviews in a persisted session history across a reload", async () => {
		await n.host.root(async (ctx) => {
			const ref = await ctx.get(CuratorStore, { session: SESSION });
			await ref.begin(
				{
					queries: [
						{
							query: "history query",
							results: [{ title: "H", url: "https://history.example", snippet: "h" }],
						},
					],
					summary: "History summary.",
					expiresAt: Date.now() + 60_000,
				},
				ctx,
			);
			await ref.submit({ summary: "History kept." }, ctx);
			await ref.dismiss({}, ctx);
		}, context);
		const readHistory = async () => {
			const ref = await n.host.get(CuratorSession, { session: SESSION }, context);
			try {
				return ref.history?.value ?? [];
			} finally {
				ref.release();
			}
		};
		let history = await readHistory();
		assert.equal(history.length, 1);
		assert.equal(history[0]!.summary, "History kept.");
		assert.equal(history[0]!.status, "submitted");
		await n.reload();
		history = await readHistory();
		assert.equal(history.length, 1);
		assert.equal(history[0]!.summary, "History kept.");
		assert.equal(history[0]!.queries[0]!.query, "history query");
	});

	it("starts a review, adds queries, changes selection and summary, and finishes submitted, cancelled or expired", async () => {
		const ref = await store();
		try {
			const begun = await ref.begin(
				{
					queries: [
						{
							query: "pi roam",
							provider: "duckduckgo",
							results: [
								{ title: "Pi", url: "https://pi.dev/", snippet: "Agentic OS" },
								{ title: "Docs", url: "https://pi.dev/docs", snippet: "Docs" },
							],
						},
					],
					summary: "First summary.",
					summaryBy: "deterministic",
					expiresAt: Date.now() + 60_000,
				},
				context,
			);
			assert.equal(begun.draft?.status, "review");
			assert.equal(begun.draft?.queries.length, 1);
			assert.equal(
				begun.draft?.queries[0]?.results.every((result) => result.selected),
				true,
			);
			const id = await ref.addSearch({ query: "extra query", provider: "brave" }, context);
			let snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.revision, begun.revision + 1);
			assert.equal(snapshot.draft?.queries[1]?.id, id);
			assert.equal(snapshot.draft?.queries[1]?.status, "pending");
			assert.equal(snapshot.draft?.queries[1]?.provider, "brave");
			assert.equal(snapshot.draft?.queries[1]?.by, "person");
			await ref.startQuery({ id }, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.queries[1]?.status, "searching");
			await ref.finishQuery(
				{
					id,
					provider: "brave",
					answer: "Answer",
					results: [{ title: "Brave hit", url: "https://example.com", snippet: "s" }],
				},
				context,
			);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.queries[1]?.status, "done");
			assert.equal(snapshot.draft?.queries[1]?.answer, "Answer");
			await ref.setSelected({ queryId: id, index: 0, selected: false }, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.queries[1]?.results[0]?.selected, false);
			await ref.setSummary({ text: "Edited summary." }, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.summary, "Edited summary.");
			assert.equal(snapshot.draft?.summaryEdited, true);
			await ref.requestRegenerate({}, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.regenerateRequested, true);
			await ref.finishRegenerate({ summary: "Regenerated.", summaryBy: "gemini" }, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.summary, "Regenerated.");
			assert.equal(snapshot.draft?.summaryBy, "gemini");
			assert.equal(snapshot.draft?.summaryEdited, false);
			assert.equal(snapshot.draft?.regenerateRequested, false);
			await ref.submit({ summary: "Final edited." }, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.status, "submitted");
			assert.equal(snapshot.draft?.summary, "Final edited.");
			assert.equal(snapshot.draft?.summaryEdited, true);
			await ref.dismiss({}, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft, null);

			// Cancelled and expired reviews, and dismiss refusing a waiting review.
			await ref.begin({ queries: [], summary: "s", expiresAt: Date.now() + 60_000 }, context);
			await assert.rejects(ref.dismiss({}, context), /still waiting/);
			await ref.cancel({}, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.status, "cancelled");
			await ref.dismiss({}, context);
			await ref.begin({ queries: [], summary: "s", expiresAt: Date.now() - 1 }, context);
			await ref.expire({}, context);
			snapshot = await ref.snapshot({}, context);
			assert.equal(snapshot.draft?.status, "expired");
		} finally {
			ref.release();
		}
	});

	it("wakes waitChange when the draft changes", async () => {
		const ref = await store();
		try {
			const begun = await ref.begin({ queries: [], summary: "s", expiresAt: Date.now() + 60_000 }, context);
			const waiting = ref.waitChange({ since: begun.revision }, context);
			const [same, next] = await Promise.all([
				waiting,
				(async () => {
					await wait(10);
					await ref.setSummary({ text: "changed" }, context);
					return ref.snapshot({}, context);
				})(),
			]);
			assert.equal(same, next.revision);
			assert.equal(next.draft?.summary, "changed");
		} finally {
			ref.release();
		}
	});
});

function initialDeps(overrides: Partial<CuratorReviewDeps> = {}): CuratorReviewDeps {
	return {
		initialQueries: [
			{
				query: "first",
				provider: "duckduckgo",
				results: [
					{ title: "Keep", url: "https://keep.example", snippet: "k" },
					{ title: "Drop", url: "https://drop.example", snippet: "d" },
				],
			},
		],
		summary: "Initial summary.",
		summaryBy: "deterministic",
		search: async (query) => ({
			query,
			provider: "brave",
			results: [{ title: "Added", url: "https://added.example", snippet: "a" }],
		}),
		summarize: async () => ({ summary: "Regenerated summary.", summaryBy: "gemini" }),
		expiresAt: Date.now() + 30_000,
		...overrides,
	};
}

describe("runCuratorReview", () => {
	it("runs added queries and regeneration while waiting, then returns the approved summary and selected results", async () => {
		await n.host.root(async (ctx) => {
			const ref = await ctx.get(CuratorStore, { session: SESSION });
			const outcomePromise = runCuratorReview(ref, ctx, initialDeps());
			await untilDraft(ref, (draft) => draft.status === "review");
			const addedId = await ref.addSearch({ query: "second", provider: "brave" }, ctx);
			await untilDraft(ref, (draft) =>
				draft.queries.some((query) => query.id === addedId && query.status === "done"),
			);
			await ref.setSelected(
				{ queryId: draftQueryId(await ref.snapshot({}, ctx), "first"), index: 1, selected: false },
				ctx,
			);
			await ref.requestRegenerate({}, ctx);
			await untilDraft(ref, (draft) => draft.summary === "Regenerated summary.");
			await ref.submit({ summary: "Approved words." }, ctx);
			const outcome = await outcomePromise;
			assert.equal(outcome.review, "approved");
			assert.equal(outcome.summary, "Approved words.");
			assert.equal(outcome.reviewEdited, true);
			assert.equal(outcome.summaryBy, "gemini");
			assert.equal(outcome.queries.length, 2);
			assert.deepEqual(
				outcome.queries[0]!.results.map((result) => result.url),
				["https://keep.example"],
			);
			assert.deepEqual(
				outcome.queries[1]!.results.map((result) => result.url),
				["https://added.example"],
			);
			assert.equal(outcome.queries[1]!.provider, "brave");
		}, context);
	});

	it("returns the original answers and summary when cancelled or expired", async () => {
		await n.host.root(async (ctx) => {
			const ref = await ctx.get(CuratorStore, { session: SESSION });
			const cancelled = runCuratorReview(ref, ctx, initialDeps());
			await untilDraft(ref, (draft) => draft.status === "review");
			await ref.cancel({}, ctx);
			const outcome = await cancelled;
			assert.equal(outcome.review, "cancelled");
			assert.equal(outcome.summary, "Initial summary.");
			assert.deepEqual(
				outcome.queries[0]!.results.map((result) => result.url),
				["https://keep.example", "https://drop.example"],
			);
		}, context);
		await n.host.root(async (ctx) => {
			const ref = await ctx.get(CuratorStore, { session: SESSION });
			const expired = runCuratorReview(ref, ctx, {
				...initialDeps(),
				expiresAt: Date.now() + 30,
			});
			const outcome = await expired;
			assert.equal(outcome.review, "expired");
			assert.equal(outcome.summary, "Initial summary.");
		}, context);
	});
});

function draftQueryId(snapshot: CuratorSnapshot, query: string): string {
	const found = snapshot.draft?.queries.find((candidate) => candidate.query === query);
	assert.ok(found, `no draft query ${query}`);
	return found.id;
}
