// The curator's server side: a session's review of a `summary-review` search. A `CuratorStore` local object per
// session holds the draft; the remote `CuratorSession` gives every signed-in person let in on the session's agent thing
// (and the session's worker and the server) a view of it; the waiting `search` tool call runs the person's added
// queries and summary regenerations while it waits for Approve, Cancel or the review's deadline.

import { randomUUID } from "node:crypto";
import {
	allow,
	awaitWithContext,
	type Context,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	type Implementation,
	invalid,
	type PiRoamPrincipal,
	type Reference,
} from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { CuratorHistoryDoc, CuratorHistoryStore, CuratorStore } from "./contract.server.ts";
import type {
	CuratorDraft,
	CuratorHistoryEntry,
	CuratorQuery,
	CuratorQueryInput,
	CuratorResult,
	CuratorResultInput,
	QueryAnswer,
	SearchHit,
	SummaryBy,
} from "./contract.ts";
import { CuratorSession } from "./contract.ts";
import { errorMessage } from "./provider-kit.ts";

/** How long a summary-review waits for the person before it ends as expired. */
export const CURATOR_TIMEOUT_MS = 15 * 60_000;
/** Past reviews kept per session. */
export const CURATOR_HISTORY_MAX = 20;

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function reviewError(): Error {
	return invalid("args", "pi-roam-websearch: no review is waiting");
}

/** The optional query fields a search answer or query carries, only where set. */
function queryOptional(provider?: string, answer?: string, error?: string) {
	return {
		...(provider === undefined ? {} : { provider }),
		...(answer === undefined ? {} : { answer }),
		...(error === undefined ? {} : { error }),
	};
}

function resultInputs(results: readonly SearchHit[]): CuratorResultInput[] {
	return results.map((result) => ({ title: result.title, url: result.url, snippet: result.snippet }));
}

/** Who wrote a summary and why a model was not used, only where set. */
function summaryFields(summaryBy?: SummaryBy, summaryNote?: string) {
	return {
		...(summaryBy === undefined ? {} : { summaryBy }),
		...(summaryNote === undefined ? {} : { summaryNote }),
	};
}

/** One search answer's optional fields and results, for a new draft's query input or a finished query. */
function answerFields(answer: QueryAnswer) {
	return {
		...queryOptional(answer.provider, answer.answer, answer.error),
		results: resultInputs(answer.results),
	};
}

/** One search answer as a new draft's query input. */
function queryInput(answer: QueryAnswer): CuratorQueryInput {
	return { query: answer.query, ...answerFields(answer) };
}

function draftResults(results: readonly CuratorResultInput[]): CuratorResult[] {
	return results.map((result) => ({ ...result, selected: true }));
}

function updateQuery(
	draft: CuratorDraft,
	queryId: string,
	change: (query: CuratorQuery) => CuratorQuery,
): CuratorDraft {
	return { ...draft, queries: draft.queries.map((query) => (query.id === queryId ? change(query) : query)) };
}

/** Serves the persisted per-session review history store on `host`. */
function serveCuratorHistory(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(CuratorHistoryStore, (_params, self) => {
		const history = self.document(CuratorHistoryDoc);
		return {
			history,
			append: async ({ session, entry }, ctx) => {
				await history.change(
					session,
					(doc) => {
						doc.entries = [entry, ...doc.entries].slice(0, CURATOR_HISTORY_MAX);
					},
					ctx,
				);
				return null;
			},
		};
	});
}

/** Serves the shared per-session curator store on `host`. */
function serveCuratorStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(CuratorStore, ({ session }, self) => {
		const history = self.get(CuratorHistoryStore, {});
		const state = self.writable<CuratorDraft | null>(null);
		const draft = self.derive([state], ([value]) => value);
		let current: CuratorDraft | null = null;
		let revision = 0;
		const waiters = new Set<() => void>();
		const commit = (next: CuratorDraft | null): void => {
			current = next;
			state.set(next);
			revision += 1;
			const waking = [...waiters];
			waiters.clear();
			for (const wake of waking) wake();
		};
		const currentSnapshot = (): { revision: number; draft: CuratorDraft | null } => ({ revision, draft: current });
		const requireReview = (): CuratorDraft => {
			if (current === null || current.status !== "review") throw reviewError();
			return current;
		};
		const record = async (draft: CuratorDraft, ctx: Context): Promise<void> => {
			if (draft.status === "review") return;
			const entry: CuratorHistoryEntry = {
				id: draft.id,
				createdAt: draft.createdAt,
				finishedAt: draft.outcomeAt ?? Date.now(),
				status: draft.status,
				queries: draft.queries,
				summary: draft.summary,
				...summaryFields(draft.summaryBy, draft.summaryNote),
				summaryEdited: draft.summaryEdited,
			};
			await history.append({ session, entry }, ctx);
		};
		const finishReview = async (status: "cancelled" | "expired", ctx: Context): Promise<null> => {
			const value = requireReview();
			const next: CuratorDraft = { ...value, status, regenerateRequested: false, outcomeAt: Date.now() };
			commit(next);
			await record(next, ctx);
			return null;
		};
		const impl: Implementation<typeof CuratorStore> = {
			draft,
			begin: async (args) => {
				const queries: CuratorQuery[] = args.queries.map((query) => ({
					id: `q-${randomUUID()}`,
					query: query.query,
					...queryOptional(query.provider, query.answer, query.error),
					results: draftResults(query.results),
					status: query.error === undefined ? "done" : "error",
					by: "agent",
				}));
				const next: CuratorDraft = {
					id: randomUUID(),
					createdAt: Date.now(),
					expiresAt: args.expiresAt,
					status: "review",
					queries,
					summary: args.summary,
					...summaryFields(args.summaryBy, args.summaryNote),
					summaryEdited: false,
					regenerateRequested: false,
				};
				commit(next);
				return currentSnapshot();
			},
			snapshot: async () => currentSnapshot(),
			startQuery: async ({ id }) => {
				const value = requireReview();
				if (!value.queries.some((query) => query.id === id && query.status === "pending")) return null;
				commit(updateQuery(value, id, (query) => ({ ...query, status: "searching" })));
				return null;
			},
			finishQuery: async ({ id, provider, answer, results, error }) => {
				const value = requireReview();
				commit(
					updateQuery(value, id, (query) => ({
						...query,
						...queryOptional(provider, answer, error),
						results: draftResults(results),
						status: error === undefined ? "done" : "error",
					})),
				);
				return null;
			},
			addSearch: async ({ query, provider }) => {
				const value = requireReview();
				const id = `q-${randomUUID()}`;
				const trimmedProvider = typeof provider === "string" ? provider.trim() : "";
				const entry: CuratorQuery = {
					id,
					query,
					...(trimmedProvider === "" || trimmedProvider === "auto" ? {} : { provider: trimmedProvider }),
					results: [],
					status: "pending",
					by: "person",
				};
				commit({ ...value, queries: [...value.queries, entry] });
				return id;
			},
			setSelected: async ({ queryId, index, selected }) => {
				const value = requireReview();
				const query = value.queries.find((candidate) => candidate.id === queryId);
				if (query === undefined || index >= query.results.length)
					throw invalid("args", "pi-roam-websearch: no such result");
				commit(
					updateQuery(value, queryId, (found) => ({
						...found,
						results: found.results.map((result, at) => (at === index ? { ...result, selected } : result)),
					})),
				);
				return null;
			},
			setSummary: async ({ text }) => {
				const value = requireReview();
				commit({
					...value,
					summary: text,
					summaryEdited: text !== value.summary || value.summaryEdited,
					regenerateRequested: false,
				});
				return null;
			},
			requestRegenerate: async () => {
				const value = requireReview();
				commit({ ...value, regenerateRequested: true });
				return null;
			},
			finishRegenerate: async ({ summary, summaryBy, summaryNote }) => {
				const value = requireReview();
				const next: CuratorDraft = { ...value, summary, summaryEdited: false, regenerateRequested: false };
				delete next.summaryNote;
				if (summaryBy !== undefined) next.summaryBy = summaryBy;
				if (summaryNote !== undefined) next.summaryNote = summaryNote;
				commit(next);
				return null;
			},
			submit: async ({ summary }, ctx) => {
				const value = requireReview();
				const text = summary ?? value.summary;
				const next: CuratorDraft = {
					...value,
					status: "submitted",
					summary: text,
					summaryEdited: value.summaryEdited || text !== value.summary,
					regenerateRequested: false,
					outcomeAt: Date.now(),
				};
				commit(next);
				await record(next, ctx);
				return null;
			},
			cancel: async (_args, ctx) => finishReview("cancelled", ctx),
			expire: async (_args, ctx) => finishReview("expired", ctx),
			dismiss: async () => {
				if (current !== null) {
					if (current.status === "review") throw invalid("args", "pi-roam-websearch: the review is still waiting");
					commit(null);
				}
				return null;
			},
			waitChange: async ({ since }, ctx) => {
				if (revision > since) return revision;
				let wake: (() => void) | undefined;
				const changed = new Promise<number>((resolve) => {
					wake = () => resolve(revision);
					waiters.add(wake);
				});
				try {
					return await awaitWithContext(changed, ctx);
				} finally {
					if (wake !== undefined) waiters.delete(wake);
				}
			},
		};
		return impl;
	});
}

/** Serves the curator session view and its access check on `host`. */
function serveCuratorSession(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		CuratorSession,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(CuratorStore, { session });
			const historyStore = self.get(CuratorHistoryStore, {});
			const history = self.derive([historyStore.history.at(session)], ([doc]) => doc.entries);
			return {
				draft: store.draft,
				history,
				addSearch: (args, ctx) => store.addSearch(args, ctx),
				setSelected: (args, ctx) => store.setSelected(args, ctx),
				setSummary: (args, ctx) => store.setSummary(args, ctx),
				regenerate: (_args, ctx) => store.requestRegenerate({}, ctx),
				submit: (args, ctx) => store.submit(args, ctx),
				cancel: (_args, ctx) => store.cancel({}, ctx),
				dismiss: (_args, ctx) => store.dismiss({}, ctx),
			};
		},
		{
			admit: ({ session }, principal, own) => {
				if (principal.kind === "server") return constant(allow({}));
				if (principal.kind === "worker") {
					return constant(
						principal.session === session
							? allow({})
							: deny("a session's worker reaches no other session's review"),
					);
				}
				const answer = own.get(SessionAccess, { session, callerKey: callerKey(principal) }).answer;
				return own.derive([answer], ([given]) =>
					given === null || !given.ticks.includes("read") ? deny("no access to this session") : allow({}),
				);
			},
		},
	);
}

/** Serves the curator store and its per-session remote view on `host`. */
export function serveCurator(host: FacetHost<PiRoamPrincipal>): void {
	serveCuratorHistory(host);
	serveCuratorStore(host);
	serveCuratorSession(host);
}

/** What `runCuratorReview` needs: the first answers and summary, and how to run added queries and summaries. */
export type CuratorReviewDeps = {
	readonly initialQueries: readonly QueryAnswer[];
	readonly summary: string;
	readonly summaryBy?: SummaryBy;
	readonly summaryNote?: string;
	/** Runs one person-added query (through the same settings and keys as the first searches). */
	search(query: string, provider?: string): Promise<QueryAnswer>;
	/** Summarizes the selected answers (through the same summary model settings as the first summary). */
	summarize(answers: readonly QueryAnswer[]): Promise<{ summary: string; summaryBy?: SummaryBy; note?: string }>;
	readonly now?: () => number;
	readonly expiresAt?: number;
};

/** What the waiting search returns after a review: the (selected) answers, the summary and how the review ended. */
export type CuratorReviewOutcome = {
	readonly queries: QueryAnswer[];
	readonly summary: string;
	readonly summaryBy?: SummaryBy;
	readonly summaryNote?: string;
	readonly review: "approved" | "cancelled" | "expired";
	readonly reviewEdited?: boolean;
};

function selectedAnswers(queries: readonly CuratorQuery[]): QueryAnswer[] {
	return queries.map((query) => ({
		query: query.query,
		...queryOptional(query.provider, query.answer, query.error),
		results: resultInputs(query.results.filter((result) => result.selected)),
	}));
}

/** Runs one person-added query and records its answer on the draft. */
async function answerPendingQuery(
	store: Reference<typeof CuratorStore>,
	ctx: Ctx<PiRoamPrincipal>,
	pending: CuratorQuery,
	search: CuratorReviewDeps["search"],
): Promise<void> {
	await store.startQuery({ id: pending.id }, ctx);
	let answer: QueryAnswer;
	try {
		answer = await search(pending.query, pending.provider);
	} catch (error) {
		answer = { query: pending.query, results: [], error: errorMessage(error) };
	}
	await store.finishQuery({ id: pending.id, ...answerFields(answer) }, ctx);
}

/** Rebuilds the draft's summary from its selected results and records it. */
async function regenerateDraft(
	store: Reference<typeof CuratorStore>,
	ctx: Ctx<PiRoamPrincipal>,
	draft: CuratorDraft,
	summarize: CuratorReviewDeps["summarize"],
): Promise<void> {
	let regenerated: { summary: string; summaryBy?: SummaryBy; note?: string };
	try {
		regenerated = await summarize(selectedAnswers(draft.queries));
	} catch (error) {
		regenerated = { summary: draft.summary, note: `Regenerating the summary failed: ${errorMessage(error)}` };
	}
	await store.finishRegenerate(
		{ summary: regenerated.summary, ...summaryFields(regenerated.summaryBy, regenerated.note) },
		ctx,
	);
}

/**
 * Runs a summary-review against session store `store` until the person approves, cancels or the review lapses. The
 * person's added queries run through `deps.search` and requested summaries through `deps.summarize` while waiting.
 */
export async function runCuratorReview(
	store: Reference<typeof CuratorStore>,
	ctx: Ctx<PiRoamPrincipal>,
	deps: CuratorReviewDeps,
): Promise<CuratorReviewOutcome> {
	const now = deps.now ?? (() => Date.now());
	let snap = await store.begin(
		{
			queries: deps.initialQueries.map(queryInput),
			summary: deps.summary,
			...summaryFields(deps.summaryBy, deps.summaryNote),
			expiresAt: deps.expiresAt ?? now() + CURATOR_TIMEOUT_MS,
		},
		ctx,
	);
	for (;;) {
		const draft = snap.draft;
		if (draft === null || draft.status !== "review") break;
		const pending = draft.queries.find((query) => query.status === "pending");
		if (pending !== undefined) {
			await answerPendingQuery(store, ctx, pending, deps.search);
			snap = await store.snapshot({}, ctx);
			continue;
		}
		if (draft.regenerateRequested) {
			await regenerateDraft(store, ctx, draft, deps.summarize);
			snap = await store.snapshot({}, ctx);
			continue;
		}
		const remaining = draft.expiresAt - now();
		if (remaining <= 0) {
			await store.expire({}, ctx);
			snap = await store.snapshot({}, ctx);
			continue;
		}
		const changed = store.waitChange({ since: snap.revision }, ctx).catch(() => undefined);
		await Promise.race([changed, delay(Math.min(Math.max(remaining, 25), 1_000))]);
		ctx.abortSignal?.throwIfAborted();
		snap = await store.snapshot({}, ctx);
	}
	const final = snap.draft;
	const base: CuratorReviewOutcome = {
		queries: deps.initialQueries.map((answer) => ({ ...answer, results: [...answer.results] })),
		summary: deps.summary,
		...summaryFields(deps.summaryBy, deps.summaryNote),
		review: "cancelled",
	};
	if (final === null || final.status === "review") return base;
	if (final.status === "expired") return { ...base, review: "expired" };
	if (final.status === "cancelled") return base;
	const summaryBy = final.summaryBy ?? deps.summaryBy;
	return {
		queries: selectedAnswers(final.queries),
		summary: final.summary,
		...summaryFields(summaryBy, final.summaryNote),
		review: "approved",
		...(final.summaryEdited ? { reviewEdited: true } : {}),
	};
}
