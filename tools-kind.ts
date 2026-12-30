// The web search tools kind's own tools for a session's agents, as `thingTools` takes them: `make`, `config`, `switch`
// and `configure`, given while the `manage` switch is on where the thing is in effect (`managedTools`). Modelled on the
// context tools kind (`plugins/context/agent-tools.ts`): a switch or a change writes in its value's transaction, so a
// script's changes all hold at once. API keys are not among them: people set those in Settings, never agents.

import {
	agentTool,
	arr,
	bool,
	Locate,
	NOT_ASKED,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	Workspace,
	WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import {
	answered,
	defineTool,
	type GivenAnswer,
	getThingWith,
	inEffectAt,
	type KindToolsDeclaration,
	MAKER_NOTE,
	makeAsAgents,
	managedTools,
	noPlace,
	type SessionObjects,
	WORKSPACE_FROM,
} from "@earendil-works/pi-roam/v1/worker/harness";
import {
	Disabled,
	FIRST_VALUES,
	KeyedProvider,
	MaxInlineChars,
	ProviderChoice,
	WebSearchSwitch,
	WebSearchToolsId,
	WebSearchToolsKind,
	WebSearchValues,
} from "./contract.ts";
import { TOOLS_DESCRIPTION, TOOLS_INSTRUCTIONS } from "./own.ts";

/** Where a make applies for the agent that made it. */
const Applies = oneOf("in-effect", "overridden", "not-yet", "elsewhere");

/** What the harness's give of a made thing says of it. */
const APPLIES: Readonly<Record<GivenAnswer, Static<typeof Applies>>> = {
	last: "in-effect",
	"not-last": "overridden",
	"not-given": "not-yet",
};

/** Where a web search tools thing's id comes from, as the tools' descriptions say it. */
const KIND_FROM = `\`thing\` from ${agentTool(Workspace.name, "things")} or a make's answer`;

/** A web search tools thing's switches, settings and which providers have a key saved, as `config` answers them. */
const Config = obj({
	disabled: Disabled,
	provider: ProviderChoice,
	searxngUrl: str(),
	maxInlineChars: MaxInlineChars,
	proxy: str(),
	ssrfAllowRanges: str(),
	cloudflareAccountId: str(),
	ninerouterUrl: str(),
	degoogUrl: str(),
	customSearchProviders: str(),
	providerBaseUrls: str(),
	browserCookies: str(),
	reviewSummaries: bool(),
	keyed: arr(KeyedProvider),
});

/** The web search tools kind's tools for the agents, as `thingTools` takes them. */
export const WEB_SEARCH_TOOLS_DECLARATION: KindToolsDeclaration = {
	description: TOOLS_DESCRIPTION,
	instructions: TOOLS_INSTRUCTIONS,
	tools: (objects) =>
		managedTools(objects.here, WebSearchToolsKind, [make(objects), config(), switchOne(), configure()]),
};

/** `make`: web search tools at a place, from those in effect there, and where they apply for this agent. */
function make({ here, given }: SessionObjects) {
	return defineTool({
		name: "make",
		description:
			`Makes web search tools in your session, or in a place (${WORKSPACE_FROM}; one place holds one: if one lives ` +
			"there, switch or configure it instead), starting from those in effect there. `disabled` lists the switches " +
			"off (search, fetch, content, and `manage`: make, config, switch and configure); `provider`, `searxngUrl` " +
			`and \`maxInlineChars\` set how searches run. Answers \`{ thing, applies }\`: \`in-effect\` (your next request ` +
			`has them), \`overridden\` (a nearer one applies to you), \`not-yet\` (they apply at a later request, or are ` +
			`hidden in your session) or \`elsewhere\` (not on your session's path). ${MAKER_NOTE}`,
		parameters: obj({
			workspace: opt(WorkspaceId),
			disabled: opt(Disabled),
			provider: opt(ProviderChoice),
			searxngUrl: opt(str({ max: 500 })),
			maxInlineChars: opt(MaxInlineChars),
		}),
		structuredOutputSchema: obj({ thing: WebSearchToolsId, applies: Applies }),
		execute: async ({ workspace, disabled, provider, searxngUrl, maxInlineChars }, _api, context) => {
			// Read before the write, so nothing fails after it: the destination, what is in effect there, the path.
			const made = await chord(async (ctx) => {
				const nearest = withTicks(await inEffectAt(here, workspace, WebSearchToolsKind, ctx), "read");
				const session = here.info.value.workspace;
				const { located } = await ctx.get(Locate, { ...NOT_ASKED, workspace: session });
				if (located.value.kind !== "ready") throw noPlace(session);
				const onPath = located.value.path.some((row) => row.workspace === (workspace ?? session));
				const input = {
					disabled: disabled ?? nearest?.disabled.value ?? [],
					provider: provider ?? nearest?.provider.value ?? FIRST_VALUES.provider,
					searxngUrl: searxngUrl ?? nearest?.searxngUrl.value ?? FIRST_VALUES.searxngUrl,
					maxInlineChars: maxInlineChars ?? nearest?.maxInlineChars.value ?? FIRST_VALUES.maxInlineChars,
				};
				return {
					thing: await makeAsAgents(here, workspace, WebSearchToolsKind, { name: "Web Search", input }, ctx),
					onPath,
				};
			}, context);
			const applies = made.onPath ? APPLIES[await given(WebSearchToolsKind, made.thing, context)] : "elsewhere";
			return answered({ thing: made.thing, applies });
		},
	});
}

/** `config`: which tools are switched off, the settings, and which providers have an API key saved. */
function config() {
	return defineTool({
		name: "config",
		description:
			"Reads which switches web search tools have off (search, fetch, content, and `manage`: make, config, switch " +
			"and configure), how searches run (`provider`, `searxngUrl`, `maxInlineChars`) and which providers have an " +
			`API key saved (${KIND_FROM}). API keys themselves are never readable: people set them in Settings.`,
		parameters: obj({ thing: WebSearchToolsId }),
		structuredOutputSchema: Config,
		replay: "safe",
		execute: async ({ thing }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const read = await getThingWith(WebSearchToolsKind, thing, "read", ctx);
					return {
						disabled: read.disabled.value,
						provider: read.provider.value,
						searxngUrl: read.searxngUrl.value,
						maxInlineChars: read.maxInlineChars.value,
						proxy: read.proxy.value,
						ssrfAllowRanges: read.ssrfAllowRanges.value,
						cloudflareAccountId: read.cloudflareAccountId.value,
						ninerouterUrl: read.ninerouterUrl.value,
						degoogUrl: read.degoogUrl.value,
						customSearchProviders: read.customSearchProviders.value,
						providerBaseUrls: read.providerBaseUrls.value,
						browserCookies: read.browserCookies.value,
						reviewSummaries: read.reviewSummaries.value,
						keyed: read.keyed.value,
					};
				}, context),
			),
	});
}

/** `switch`: one switch flipped on or off, the others kept (in its value's transaction). */
function switchOne() {
	return defineTool({
		name: "switch",
		description:
			"Switches `tool` (`search`, `fetch`, `content`, or `manage`: make, config, switch and configure) on " +
			`(\`on: true\`) or off in web search tools you may edit (${KIND_FROM}); the other switches stay as they are. ` +
			"Answers `{ disabled }`: the switches off now.",
		parameters: obj({ thing: WebSearchToolsId, tool: WebSearchSwitch, on: bool() }),
		structuredOutputSchema: obj({ disabled: Disabled }),
		execute: async ({ thing, tool, on }, _api, context) =>
			answered({
				disabled: await chord(
					async (ctx) =>
						(await getThingWith(WebSearchToolsKind, thing, "edit", ctx)).switchTool({ tool, on }, ctx),
					context,
				),
			}),
	});
}

/** `configure`: the settings given changed, the others kept (in their value's transaction). */
function configure() {
	return defineTool({
		name: "configure",
		description:
			`Changes the settings you give of web search tools you may edit (${KIND_FROM}): \`provider\`, \`searxngUrl\`, ` +
			"`maxInlineChars`, and the advanced fields `proxy` (http(s) proxy URL), `ssrfAllowRanges` (comma-separated " +
			"CIDRs exempt from the private-address guard), `cloudflareAccountId`, `ninerouterUrl`, `degoogUrl` and " +
			"`customSearchProviders` (JSON — not readable back through this tool), `providerBaseUrls`, `browserCookies` " +
			"and `reviewSummaries` (auto-summary waits for review in the pane). Answers the settings now.",
		parameters: obj({
			thing: WebSearchToolsId,
			provider: opt(ProviderChoice),
			searxngUrl: opt(str({ max: 500 })),
			maxInlineChars: opt(MaxInlineChars),
			proxy: opt(str({ max: 500 })),
			ssrfAllowRanges: opt(str({ max: 2_000 })),
			cloudflareAccountId: opt(str({ max: 200 })),
			ninerouterUrl: opt(str({ max: 500 })),
			degoogUrl: opt(str({ max: 500 })),
			customSearchProviders: opt(str({ max: 20_000 })),
			providerBaseUrls: opt(str({ max: 10_000 })),
			browserCookies: opt(str({ max: 100 })),
			reviewSummaries: opt(bool()),
		}),
		structuredOutputSchema: WebSearchValues,
		execute: async ({ thing, ...change }, _api, context) =>
			answered(
				await chord(
					async (ctx) => (await getThingWith(WebSearchToolsKind, thing, "edit", ctx)).configure(change, ctx),
					context,
				),
			),
	});
}
