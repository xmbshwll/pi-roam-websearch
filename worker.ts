// The web search tools on a session's worker: the kind's own tools (`make`, `config`, `switch`, `configure`:
// `tools-kind.ts`) and, through the nearest web search tools thing held with Use, the `search`, `fetch` and `content`
// tools (`tools.ts`), each while its switch is on and `manage` for the kind's own tools (`managedPart`). A tool is
// built with the thing's inline limit; `againWhen` has the part called again when a switch or the limit changes, and
// a call is checked again at the call, as the context tools do (`plugins/context/worker.ts`).

import { type Context, defineFacet, forbidden, until, withTicks } from "@earendil-works/pi-roam/v1";
import {
	againAll,
	againWhen,
	type HarnessTool,
	type HeldThing,
	managedPart,
	thingHarness,
	thingTools,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { WEB_SEARCH_SWITCHES, type WebSearchTool, type WebSearchToolsId, WebSearchToolsKind } from "./contract.ts";
import { CONTENT_TOOL, FETCH_TOOL, SEARCH_TOOL, SOURCE_CHECK_TOOL } from "./own.ts";
import { contentTool, fetchTool, type SearchRunner, searchTool, sourceCheckTool } from "./tools.ts";
import { WEB_SEARCH_TOOLS_DECLARATION } from "./tools-kind.ts";

/** A web search tools thing the agent holds. */
type Held = HeldThing<typeof WebSearchToolsKind>;

/** Each tool's switch, by the tool's installed name. */
const SWITCHES: Readonly<Record<string, WebSearchTool>> = {
	[SEARCH_TOOL]: "search",
	[FETCH_TOOL]: "fetch",
	[CONTENT_TOOL]: "content",
	[SOURCE_CHECK_TOOL]: "source_check",
};

export default defineFacet((_host, self) => {
	thingTools(self, WebSearchToolsKind, WEB_SEARCH_TOOLS_DECLARATION);

	// The runner the tools share: always the `use` reference of the thing in effect now, so tools built for an earlier
	// part call reach the current thing.
	let current: SearchRunner | undefined;
	const runner: SearchRunner = {
		search: (args, context) => {
			if (current === undefined) throw forbidden("web-search: the web search tools are no longer given here");
			return current.search(args, context);
		},
		fetch: (args, context) => {
			if (current === undefined) throw forbidden("web-search: the web search tools are no longer given here");
			return current.fetch(args, context);
		},
		sourceCheck: (args, context) => {
			if (current === undefined) throw forbidden("web-search: the web search tools are no longer given here");
			return current.sourceCheck(args, context);
		},
	};

	// The tools made for one inline limit, kept so a part called again with an unchanged limit installs nothing new.
	let built: { readonly limit: number; readonly tools: HarnessTool[] } | undefined;
	const toolsWith = (limit: number): HarnessTool[] => {
		if (built?.limit !== limit) {
			built = {
				limit,
				tools: [
					searchTool(runner, limit),
					fetchTool(runner, limit),
					contentTool(limit),
					sourceCheckTool(runner, limit),
				],
			};
		}
		return built.tools;
	};

	// The thing the part was last given as the nearest: a nearer one made since (or none held any more) calls the part
	// again, and a tool built from the one before refuses its call from then on.
	let nearestNow: WebSearchToolsId | undefined;
	const inEffect = (thing: WebSearchToolsId) => thing === nearestNow;
	thingHarness(self, WebSearchToolsKind, (things) => {
		const nearest = things.at(-1);
		nearestNow = nearest?.thing;
		const use = nearest === undefined ? undefined : withTicks(nearest.ref, "use");
		if (nearest === undefined || use === undefined) {
			current = undefined;
			return {};
		}
		current = use;
		const disabled = use.disabled.value;
		const tools = toolsWith(use.maxInlineChars.value).filter((tool) => !disabled.includes(SWITCHES[tool.name]!));
		return {
			tools: tools.map((tool) => guarded(tool, nearest, inEffect)),
			...managedPart(disabled),
			again: againAll(
				// The switches off as one string in the kind's order, compared with `===`: an exception to the repo's
				// no-serialized-compare rule (a rare flip; simple), as the context tools' part does.
				againWhen([use.disabled], (off) => WEB_SEARCH_SWITCHES.filter((name) => off.includes(name)).join(",")),
				againWhen([use.maxInlineChars], (limit) => limit),
			),
		};
	});
});

/**
 * `tool` offered to the model, refusing a call once `held` is no longer the thing in effect (`inEffect`), its reference
 * no longer gives the agents Use, or it switches the tool off.
 */
function guarded(tool: HarnessTool, held: Held, inEffect: (thing: WebSearchToolsId) => boolean): HarnessTool {
	const name = SWITCHES[tool.name]!;
	return {
		...tool,
		execute: async (args, api, context) => {
			// The reference's state decides first: loading says nothing about access, so the call waits until it
			// settles; any other state but live is refused, on purpose (its grant and state are only their last values).
			if (held.ref.state.value.kind === "loading") await settled(held.ref.state, context);
			if (!inEffect(held.thing))
				throw forbidden(`web-search: ${tool.name} comes from web search tools no longer in effect`);
			const use = held.ref.state.value.kind === "live" ? withTicks(held.ref, "use") : undefined;
			if (use === undefined) throw forbidden(`web-search: ${tool.name} is no longer given here`);
			if (use.disabled.value.includes(name)) throw forbidden(`web-search: ${tool.name} is switched off here`);
			return tool.execute(args, api, context);
		},
	} as HarnessTool;
}

/**
 * Waits until `state` leaves `loading` (its reference ending ends the wait too, the watch with it); rejects only with
 * `context`'s abort reason.
 */
async function settled(state: Held["ref"]["state"], context: Context): Promise<void> {
	try {
		await until(state, (now) => now.kind !== "loading", context);
	} catch {
		context.abortSignal?.throwIfAborted();
	}
}
