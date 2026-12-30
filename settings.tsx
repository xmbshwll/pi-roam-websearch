// The web search tools kind's Settings part and make form: one switch per tool, the harness's "Agents pick their own
// tools" (`manage`), then how searches run (`provider`, `searxngUrl`, `maxInlineChars`) and the provider API keys
// (typed, masked, saved to Pi's secret vault; never shown back). Each control writes only its own field in its value's
// transaction, so another person's change meanwhile stays. One column, desktop and phone alike.

import { Stack } from "@earendil-works/elanor-react";
import type { ThingId } from "@earendil-works/pi-roam/v1";
import { MANAGE } from "@earendil-works/pi-roam/v1/harness";
import {
	ActionRow,
	CheckRow,
	ErrorLine,
	InputRow,
	type MakeProps,
	PickRow,
	RowHeading,
	RowList,
	RowNote,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
	useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { LimitRow, ManageRow } from "@earendil-works/pi-roam/v1/web/harness";
import { useState } from "react";
import {
	FIRST_VALUES,
	type KeyedProvider,
	type ProviderChoice,
	WEB_SEARCH_TOOLS,
	type WebSearchSwitch,
	type WebSearchTool,
	WebSearchToolsKind,
	type WebSearchValues,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { KEYED_PROVIDERS, PROVIDER_IDS, PROVIDER_TITLES } from "./provider-meta.ts";

/** Each tool's label, by its name. */
const TOOL_LABELS = { search: "toolSearch", fetch: "toolFetch", content: "toolContent" } as const satisfies Record<
	WebSearchTool,
	string
>;

/** Each key row's label, by provider. */
const KEY_LABELS = {
	exa: "keyExa",
	brave: "keyBrave",
	tavily: "keyTavily",
	perplexity: "keyPerplexity",
	jina: "keyJina",
	firecrawl: "keyFirecrawl",
} as const satisfies Record<KeyedProvider, string>;

/** The inline character limits offered. */
const CHAR_LIMITS: readonly number[] = [10_000, 30_000, 60_000];

type Settings = ThingSettingsProps<typeof WebSearchToolsKind>;
type Held = Settings["held"];
type Edit = NonNullable<Held["can"]["edit"]>;

/** The settings as the form edits them. */
type Fields = WebSearchValues & { readonly disabled: readonly WebSearchSwitch[] };

/** What the make form hands over. */
type Props = MakeProps<{
	readonly disabled: WebSearchSwitch[];
	readonly provider: ProviderChoice;
	readonly searxngUrl: string;
	readonly maxInlineChars: number;
}>;

/** The kind's first values: every switch on and the default settings. */
const FIRST: Fields = { disabled: [], ...FIRST_VALUES };

/** What the make form reads of the web search tools it overrides. */
const READ = ["disabled", "provider", "searxngUrl", "maxInlineChars"] as const;

/** The make form: starting from the thing it overrides when given (Override here), else the first values. */
export function WebSearchToolsMake({ overrides, ...props }: Props) {
	return overrides === undefined ? <MakeForm {...props} start={FIRST} /> : <FromThing {...props} thing={overrides} />;
}

/** The make form starting from `thing`'s fields, as `useOverriddenStart` keeps them. */
function FromThing({ thing, ...props }: Props & { readonly thing: ThingId }) {
	const { start } = useOverriddenStart(
		WebSearchToolsKind,
		props.workspace,
		thing,
		READ,
		(data): Fields => ({
			disabled: data.disabled,
			provider: data.provider,
			searxngUrl: data.searxngUrl,
			maxInlineChars: data.maxInlineChars,
		}),
		FIRST,
	);
	return start === undefined ? null : <MakeForm {...props} start={start} />;
}

/** The make form over `start`, each change telling the frame. Provider settings left out keep `start`'s values. */
function MakeForm({ blocked, onState, prefill, start }: Props & { readonly start: Fields }) {
	const [fields, setFields] = useState<Fields>({ ...start, ...prefill });
	const { t } = useMessages(messages);
	useMakeState(
		onState,
		() => ({
			kind: "ready",
			input: {
				disabled: [...fields.disabled],
				provider: fields.provider,
				searxngUrl: fields.searxngUrl,
				maxInlineChars: fields.maxInlineChars,
			},
		}),
		[fields],
	);
	return (
		<>
			<RowNote>{t("toolsNote")}</RowNote>
			<RowList data={{ "data-web-search-make": "" }}>
				{WEB_SEARCH_TOOLS.map((tool) => (
					<CheckRow
						checked={!fields.disabled.includes(tool)}
						data={{ "data-web-search-switch": tool }}
						description={
							tool === "fetch" ? t("toolFetchLine") : tool === "content" ? t("toolContentLine") : undefined
						}
						key={tool}
						label={t(TOOL_LABELS[tool])}
						onChange={
							blocked
								? undefined
								: (on) => setFields({ ...fields, disabled: switched(fields.disabled, tool, on) })
						}
					/>
				))}
			</RowList>
			<RowList data={{ "data-web-search-make-provider": "" }}>
				<ProviderPick
					blocked={blocked}
					value={fields.provider}
					onPick={blocked ? undefined : (provider) => setFields({ ...fields, provider })}
				/>
			</RowList>
		</>
	);
}

/** The Settings part: shown to a reader (Read), changed by a caller with Edit unless the screen shows it from above. */
export function WebSearchToolsSettings({ held, readOnly }: Settings) {
	const { t } = useMessages(messages);
	const disabled = useWatch(held.can.read?.disabled);
	const provider = useWatch(held.can.read?.provider);
	const searxngUrl = useWatch(held.can.read?.searxngUrl);
	const maxInlineChars = useWatch(held.can.read?.maxInlineChars);
	const keyed = useWatch(held.can.read?.keyed);
	const edit = readOnly ? undefined : held.can.edit;
	if (
		disabled === undefined ||
		provider === undefined ||
		searxngUrl === undefined ||
		maxInlineChars === undefined ||
		keyed === undefined
	)
		return null;
	return (
		<Stack data-web-search-settings gap="xxSmall">
			<RowNote>{t("toolsNote")}</RowNote>
			<SwitchRows disabled={disabled} edit={edit} held={held} />
			<RowList data={{ "data-web-search-settings": "" }}>
				<ProviderRow edit={edit} held={held} provider={provider} />
				<SearxngRow edit={edit} held={held} url={searxngUrl} />
				<LimitSetting edit={edit} held={held} value={maxInlineChars} />
			</RowList>
			<RowHeading>{t("keysHeading")}</RowHeading>
			<RowNote>{t("keysNote")}</RowNote>
			<RowList data={{ "data-web-search-keys": "" }}>
				{KEYED_PROVIDERS.map((keyedProvider) => (
					<KeyRows
						edit={edit}
						held={held}
						key={keyedProvider}
						provider={keyedProvider}
						saved={keyed.includes(keyedProvider)}
					/>
				))}
			</RowList>
		</Stack>
	);
}

/** `off` with `tool` switched on or off. */
function switched(off: readonly WebSearchSwitch[], tool: WebSearchSwitch, on: boolean): WebSearchSwitch[] {
	return on ? off.filter((name) => name !== tool) : [...off, tool];
}

/** The provider picker's options: Auto and every provider, by people's names. */
function useProviderOptions() {
	const { t } = useMessages(messages);
	return [
		{ value: "auto" as const, label: t("providerAuto") },
		...PROVIDER_IDS.map((id) => ({ value: id, label: PROVIDER_TITLES[id] })),
	];
}

/** The provider picker row, for the make form and the Settings part. */
function ProviderPick({
	value,
	blocked,
	onPick,
	description,
	data,
}: {
	readonly value: ProviderChoice;
	readonly blocked?: boolean;
	readonly onPick: ((next: ProviderChoice) => void) | undefined;
	readonly description?: string;
	readonly data?: Record<string, string>;
}) {
	const { t } = useMessages(messages);
	const options = useProviderOptions();
	return (
		<PickRow
			{...(data === undefined ? {} : { data })}
			{...(description === undefined ? {} : { description })}
			label={t("providerLabel")}
			options={options}
			pending={blocked ?? false}
			presentation="dropdown"
			value={value}
			onPick={onPick}
		/>
	);
}

/** One switch per tool and `manage`; each row saves on its own. */
function SwitchRows({
	disabled,
	edit,
	held,
}: {
	readonly disabled: readonly WebSearchSwitch[];
	readonly edit?: Edit;
	readonly held: Held;
}) {
	const action = useAction(held);
	const { t } = useMessages(messages);
	const onSwitch =
		edit === undefined
			? undefined
			: (tool: WebSearchSwitch, on: boolean) => void action.run((ctx) => edit.switchTool({ tool, on }, ctx));
	return (
		<RowList data={{ "data-web-search-switches": "" }}>
			{WEB_SEARCH_TOOLS.map((tool) => (
				<SwitchRow
					checked={!disabled.includes(tool)}
					data={{ "data-web-search-switch": tool }}
					description={
						tool === "fetch" ? t("toolFetchLine") : tool === "content" ? t("toolContentLine") : undefined
					}
					disabled={action.pending}
					key={tool}
					label={t(TOOL_LABELS[tool])}
					onChange={onSwitch === undefined ? undefined : (on) => onSwitch(tool, on)}
				/>
			))}
			<ManageRow off={disabled} onSwitch={onSwitch === undefined ? undefined : (on) => onSwitch(MANAGE, on)} />
			{action.error === undefined ? null : (
				<li>
					<ErrorLine text={action.error} />
				</li>
			)}
		</RowList>
	);
}

/** The search provider choice: `auto` or one provider. */
function ProviderRow({
	provider,
	edit,
	held,
}: {
	readonly provider: ProviderChoice;
	readonly edit?: Edit;
	readonly held: Held;
}) {
	const action = useAction(held);
	const { t } = useMessages(messages);
	return (
		<>
			<ProviderPick
				blocked={action.pending}
				data={{ "data-web-search-provider": "" }}
				description={t("providerNote")}
				value={provider}
				onPick={
					edit === undefined
						? undefined
						: (next: ProviderChoice) => {
								if (next !== provider) void action.run((ctx) => edit.configure({ provider: next }, ctx));
							}
				}
			/>
			{action.error === undefined ? null : (
				<li>
					<ErrorLine text={action.error} />
				</li>
			)}
		</>
	);
}

/** The SearXNG base URL: typed in place, saved on Enter; blank turns it off. */
function SearxngRow({ url, edit, held }: { readonly url: string; readonly edit?: Edit; readonly held: Held }) {
	const action = useAction(held);
	const { t } = useMessages(messages);
	const [draft, setDraft] = useState<string>();
	const shown = draft ?? url;
	const save = async () => {
		if (edit === undefined || draft === undefined) return;
		if (draft.trim() === url) return setDraft(undefined);
		const sent = draft;
		const result = await action.overlap((ctx) => edit.configure({ searxngUrl: sent }, ctx));
		if (result.kind === "done") setDraft((now) => (now === sent ? undefined : now));
	};
	return (
		<>
			<InputRow
				data={{ "data-web-search-searxng": "" }}
				description={t("searxngNote")}
				label={t("searxngLabel")}
				placeholder={t("searxngPlaceholder")}
				value={shown}
				onChange={edit === undefined ? () => undefined : setDraft}
				onSubmit={edit === undefined ? undefined : () => void save()}
			/>
			{action.error === undefined ? null : (
				<li>
					<ErrorLine text={action.error} />
				</li>
			)}
		</>
	);
}

/** The inline character limit: a preset row, saved at once on pick. */
function LimitSetting({ value, edit, held }: { readonly value: number; readonly edit?: Edit; readonly held: Held }) {
	const action = useAction(held);
	const { t } = useMessages(messages);
	return (
		<>
			<LimitRow
				data={{ "data-web-search-chars": "" }}
				format={(count) => t("chars", count)}
				label={t("maxInlineCharsLabel")}
				onPick={
					edit === undefined
						? undefined
						: (count) => void action.run((ctx) => edit.configure({ maxInlineChars: count }, ctx))
				}
				pending={action.pending}
				presets={CHAR_LIMITS}
				value={value}
			/>
			{action.error === undefined ? null : (
				<li>
					<ErrorLine text={action.error} />
				</li>
			)}
		</>
	);
}

/** One provider's API key: masked input saved on Enter, with Remove when a key is saved. Empty shows the placeholder. */
function KeyRows({
	provider,
	saved,
	edit,
	held,
}: {
	readonly provider: KeyedProvider;
	readonly saved: boolean;
	readonly edit?: Edit;
	readonly held: Held;
}) {
	const save = useAction(held);
	const remove = useAction(held);
	const { t } = useMessages(messages);
	const [draft, setDraft] = useState("");
	const store = async () => {
		if (edit === undefined) return;
		const value = draft.trim();
		if (value === "") return;
		const result = await save.run((ctx) => edit.setKey({ provider, value }, ctx));
		if (result.kind === "done") setDraft("");
	};
	return (
		<>
			<InputRow
				data={{ "data-web-search-key": provider }}
				description={saved ? t("keySaved") : t("keyNotSet")}
				label={t(KEY_LABELS[provider])}
				placeholder={saved ? t("keySavedPlaceholder") : t("keyPlaceholder")}
				secret
				value={draft}
				onChange={edit === undefined ? () => undefined : setDraft}
				onSubmit={edit === undefined ? undefined : () => void store()}
			/>
			{save.error === undefined ? null : (
				<li>
					<ErrorLine text={save.error} />
				</li>
			)}
			{saved && edit !== undefined ? (
				<ActionRow
					danger
					disabled={remove.pending}
					label={t("removeKey", PROVIDER_TITLES[provider])}
					onChoose={() => void remove.run((ctx) => edit.removeKey({ provider }, ctx))}
				/>
			) : null}
			{remove.error === undefined ? null : (
				<li>
					<ErrorLine text={remove.error} />
				</li>
			)}
		</>
	);
}
