// Using the Pi's own model provider sign-ins (OpenAI Codex / ChatGPT Plus-Pro, Kimi Code) for web search. A session's
// agents already hold Use on the model providers they may send requests to; this holds those providers through the
// public ModelProvider interface (thingAs) and asks each for one request's auth (`authorize`), which refreshes an
// expired OAuth token on the server. No token is stored, cached or logged here.

import { type Ctx, type PiRoamPrincipal, type Reference, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	type ModelId,
	type ModelProvider,
	type ProviderId,
	type ProviderRows,
	SessionModels,
} from "@earendil-works/pi-roam/v1/providers";
import type { thingAs } from "@earendil-works/pi-roam/v1/server";
import type { PiSearchCredential } from "./provider-pi.ts";

/** The Pi model provider types a web search provider can use: ChatGPT Codex and Kimi Code. */
export const PI_SEARCH_PROVIDER_TYPES = ["openai-codex", "kimi-coding"] as const;

/** A Pi model provider type usable for web search (see `PI_SEARCH_PROVIDER_TYPES`). */
export type PiSearchProviderType = (typeof PI_SEARCH_PROVIDER_TYPES)[number];

const PROVIDER_LABELS: Record<PiSearchProviderType, string> = {
	"openai-codex": "OpenAI Codex",
	"kimi-coding": "Kimi Code",
};

/** Holds model provider things through the `ModelProvider` interface, made once in a server facet's factory. */
export type PiProviderHolder = ReturnType<typeof thingAs<typeof ModelProvider>>;

type ProviderRef = Awaited<ReturnType<PiProviderHolder>>;
type SessionModelsRef = Reference<typeof SessionModels>;
type HeldCandidate = { provider: ProviderId; providerType: PiSearchProviderType; ref: ProviderRef };

/** Whether `value` is one of the Pi model provider types usable for search. */
export function isPiSearchProviderType(value: string): value is PiSearchProviderType {
	return (PI_SEARCH_PROVIDER_TYPES as readonly string[]).includes(value);
}

/** A provider auth's bearer token (`apiKey`, else an `Authorization: Bearer …` header) and its other headers. */
function credentialHeaders(
	apiKey: string | undefined,
	headers: Readonly<Record<string, string | null>> | undefined,
): PiSearchCredential {
	const out: Record<string, string> = {};
	let bearer = typeof apiKey === "string" ? apiKey.trim() : "";
	for (const [name, value] of Object.entries(headers ?? {})) {
		if (typeof value !== "string") continue;
		if (name.toLowerCase() === "authorization") {
			if (bearer === "") bearer = /^Bearer\s+(.+)$/i.exec(value.trim())?.[1]?.trim() ?? "";
			continue;
		}
		out[name] = value;
	}
	return { apiKey: bearer, headers: out };
}

function signInAgain(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return code === "pi.providers.sign-in-again" || code === "sign-in-again";
}

/** Sleeps `ms` (a bound on waiting for the session's model list to finish loading). */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** `work()`'s value, or `fallback` when it throws. */
async function attempt<T>(work: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await work();
	} catch {
		return fallback;
	}
}

function isSignedIn(ref: ProviderRef): boolean {
	return ref.info?.value.status === "signedIn";
}

/** A model for `providerType` from its listed rows, preferring a Codex model for OpenAI Codex. */
export function pickPiProviderModel(
	rows: readonly ProviderRows[],
	provider: ProviderId,
	providerType: PiSearchProviderType,
): string | undefined {
	const row = rows.find((candidate) => candidate.provider === provider);
	const models = (row?.models ?? []).map((info) => info.model).filter((model) => model !== "");
	if (models.length === 0) return undefined;
	if (providerType === "openai-codex") {
		const codex = models.find((model) => /codex|gpt-5\.6/i.test(model));
		if (codex !== undefined) return codex;
	}
	return models[0];
}

/** The model's bound definition revision when the session's list offers one (needed by configured providers). */
async function boundRevision(
	list: SessionModelsRef,
	provider: ProviderId,
	model: string,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<string | undefined> {
	try {
		const definition = list.definition;
		if (definition === undefined) return undefined;
		const value = await definition({ provider, model: model as ModelId }, ctx);
		if (typeof value === "object" && value !== null) {
			const record = value as { kind?: unknown; revision?: unknown };
			if (record.kind === "bound" && typeof record.revision === "string") return record.revision;
		}
	} catch {
		// A plain or unconfigured provider needs no revision.
	}
	return undefined;
}

type SessionModelList = {
	list: SessionModelsRef;
	rows: ProviderRows[];
	providerIds: ProviderId[];
};

/** Holds the session's `SessionModels` list for its own agents and reads its provider rows. */
async function readSessionModels(ctx: Ctx<PiRoamPrincipal>): Promise<SessionModelList | undefined> {
	const principal = ctx.principal;
	if (principal?.kind !== "worker") return undefined;
	let list: SessionModelsRef;
	try {
		list = await ctx.get(SessionModels, {
			workspace: principal.session as unknown as WorkspaceId,
			agents: "own",
		});
	} catch {
		return undefined;
	}
	// The list completes when the session's model providers have loaded; wait briefly so a first call sees them.
	await attempt(async () => {
		await Promise.race([until(list.complete, (done) => done, ctx), sleep(1_500)]);
	}, undefined);
	const providerIds = [...list.providers.value];
	const listRows = list.list;
	const rows =
		listRows === undefined ? [] : await attempt(async () => [...(await listRows({}, ctx))], [] as ProviderRows[]);
	return { list, rows, providerIds };
}

/** Holds provider `provider` in the first workspace that admits it. */
async function holdProvider(
	asProvider: PiProviderHolder,
	ctx: Ctx<PiRoamPrincipal>,
	provider: ProviderId,
	workspaces: readonly WorkspaceId[],
): Promise<ProviderRef | undefined> {
	for (const workspace of workspaces) {
		try {
			return await asProvider({ workspace, thing: provider }, ctx);
		} catch {
			// Try the next workspace (the provider may live in Pi or in the session).
		}
	}
	return undefined;
}

/** The model provider types among `candidates` that a SessionModels list offers and marks signed in. */
async function holdCandidates(
	asProvider: PiProviderHolder,
	ctx: Ctx<PiRoamPrincipal>,
	providerIds: readonly ProviderId[],
	candidates: readonly PiSearchProviderType[],
): Promise<HeldCandidate[]> {
	const principal = ctx.principal;
	if (principal?.kind !== "worker") return [];
	const workspaces: WorkspaceId[] = [principal.session as unknown as WorkspaceId, "" as WorkspaceId];
	const held: HeldCandidate[] = [];
	for (const provider of providerIds) {
		const ref = await holdProvider(asProvider, ctx, provider, workspaces);
		if (ref === undefined) continue;
		const rawType = ref.info?.value.providerType;
		if (typeof rawType !== "string" || !isPiSearchProviderType(rawType)) continue;
		const providerType: PiSearchProviderType = rawType;
		if (!candidates.includes(providerType)) continue;
		held.push({ provider, providerType, ref });
	}
	return held;
}

/** The requested signed-in-capable providers held for this session, with its model rows. */
async function heldForSession(
	asProvider: PiProviderHolder,
	ctx: Ctx<PiRoamPrincipal>,
	candidates: readonly PiSearchProviderType[],
): Promise<{ models: SessionModelList; held: HeldCandidate[] } | undefined> {
	const models = await readSessionModels(ctx);
	if (models === undefined) return undefined;
	return { models, held: await holdCandidates(asProvider, ctx, models.providerIds, candidates) };
}

/** The Pi model provider types available (signed in and listed for this session's agents) from `candidates`. */
export async function discoverPiProviders(
	asProvider: PiProviderHolder,
	ctx: Ctx<PiRoamPrincipal>,
	candidates: readonly PiSearchProviderType[] = PI_SEARCH_PROVIDER_TYPES,
): Promise<PiSearchProviderType[]> {
	return attempt(async () => {
		const found = await heldForSession(asProvider, ctx, candidates);
		if (found === undefined) return [] as PiSearchProviderType[];
		const types = new Set<PiSearchProviderType>();
		for (const { providerType, ref } of found.held) {
			if (isSignedIn(ref)) types.add(providerType);
		}
		return [...types];
	}, [] as PiSearchProviderType[]);
}

/**
 * One request's auth from the Pi's sign-in to model provider type `providerType`, or `undefined` when no such sign-in
 * is available to this session. Refreshes an expired credential on the server; throws with a clear message when the
 * person must sign in again.
 */
export async function authorizePiProvider(
	asProvider: PiProviderHolder,
	ctx: Ctx<PiRoamPrincipal>,
	providerType: PiSearchProviderType,
	preferredModel?: string,
): Promise<PiSearchCredential | undefined> {
	const found = await heldForSession(asProvider, ctx, [providerType]);
	if (found === undefined) return undefined;
	let lastError: unknown;
	for (const { provider, ref } of found.held) {
		if (!isSignedIn(ref)) continue;
		const listed = pickPiProviderModel(found.models.rows, provider, providerType);
		const model = preferredModel?.trim() || listed;
		const revision = model === undefined ? undefined : await boundRevision(found.models.list, provider, model, ctx);
		const authorize = ref.authorize;
		if (typeof authorize !== "function") continue;
		try {
			const args: { model?: ModelId; revision?: string } = {
				...(model === undefined ? {} : { model: model as ModelId }),
				...(revision === undefined ? {} : { revision }),
			};
			const result = await authorize(args, ctx);
			const credential = credentialHeaders(result.auth.apiKey, result.auth.headers);
			if (credential.apiKey === "") continue;
			return { ...credential, ...(model === undefined ? {} : { model }) };
		} catch (error) {
			lastError = error;
			if (signInAgain(error)) {
				throw new Error(
					`the Pi ${PROVIDER_LABELS[providerType]} sign-in needs to be renewed: sign in again under Settings → Models`,
				);
			}
		}
	}
	if (lastError !== undefined) throw lastError;
	return undefined;
}
