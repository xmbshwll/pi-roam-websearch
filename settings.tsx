// The web search tools kind's Settings part and make form: one switch per tool, the harness's "Agents pick their own
// tools" (`manage`), then how searches run (`provider`, `searxngUrl`, `maxInlineChars`) and the provider API keys
// (typed, masked, saved to Pi's secret vault; never shown back). Each control writes only its own field in its value's
// transaction, so another person's change meanwhile stays. One column, desktop and phone alike.

import { Stack } from "@earendil-works/elanor-react";
import { PI_WORKSPACE, type ThingId, type WorkspaceId } from "@earendil-works/pi-roam/v1";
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
	SearchField,
	SwitchRow,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
	useOverriddenStart,
	useThing,
	useThings,
	useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { LimitRow, ManageRow } from "@earendil-works/pi-roam/v1/web/harness";
import { type ReactNode, useState } from "react";
import {
	FIRST_VALUES,
	type KeyedProvider,
	type ProviderChoice,
	WEB_SEARCH_TOOLS,
	type WebSearchSwitch,
	type WebSearchTool,
	type WebSearchToolsId,
	WebSearchToolsKind,
} from "./contract.ts";
import { messages } from "./messages.ts";
import { ProviderMark, providerColor } from "./provider-icons.tsx";
import { PROVIDER_IDS, PROVIDER_TITLES, SECRET_NAMES } from "./provider-meta.ts";

/** Each tool's label, by its name. */
const TOOL_LABELS = {
	search: "toolSearch",
	fetch: "toolFetch",
	content: "toolContent",
	source_check: "toolSourceCheck",
} as const satisfies Record<WebSearchTool, string>;

/** Each tool's note key, by its name (search has none). */
const TOOL_NOTES = {
	search: undefined,
	fetch: "toolFetchLine",
	content: "toolContentLine",
	source_check: "toolSourceCheckLine",
} as const satisfies Record<WebSearchTool, string | undefined>;

/** Each key row's label, by provider. */
const KEY_LABELS = {
	exa: "keyExa",
	brave: "keyBrave",
	tavily: "keyTavily",
	perplexity: "keyPerplexity",
	jina: "keyJina",
	firecrawl: "keyFirecrawl",
	openai: "keyOpenai",
	gemini: "keyGemini",
	xai: "keyXai",
	mistral: "keyMistral",
	deepseek: "keyDeepseek",
	ollama: "keyOllama",
	kagi: "keyKagi",
	bocha: "keyBocha",
	valyu: "keyValyu",
	you: "keyYou",
	linkup: "keyLinkup",
	parallel: "keyParallel",
	anysearch: "keyAnysearch",
	keenable: "keyKeenable",
	ceramic: "keyCeramic",
	tinyfish: "keyTinyfish",
	searchinfinity: "keySearchinfinity",
	querit: "keyQuerit",
	degoog: "keyDegoog",
	ninerouter: "keyNinerouter",
	cloudflare: "keyCloudflare",
	tabstack: "keyTabstack",
	zai: "keyZai",
	baizhi: "keyBaizhi",
	github: "keyGithub",
} as const satisfies Record<KeyedProvider, string>;

/** The inline character limits offered. */
const CHAR_LIMITS: readonly number[] = [10_000, 30_000, 60_000];

type Settings = ThingSettingsProps<typeof WebSearchToolsKind>;
type Held = Settings["held"];
type Edit = NonNullable<Held["can"]["edit"]>;

/** The settings the make form edits (the advanced fields keep their defaults or the overridden thing's values). */
type Fields = {
	readonly disabled: readonly WebSearchSwitch[];
	readonly provider: ProviderChoice;
	readonly searxngUrl: string;
	readonly maxInlineChars: number;
};

/** What the make form hands over. */
type Props = MakeProps<{
	readonly disabled: WebSearchSwitch[];
	readonly provider: ProviderChoice;
	readonly searxngUrl: string;
	readonly maxInlineChars: number;
}>;

/** The kind's first values: every switch on and the default settings. */
const FIRST: Fields = {
	disabled: [],
	provider: FIRST_VALUES.provider,
	searxngUrl: FIRST_VALUES.searxngUrl,
	maxInlineChars: FIRST_VALUES.maxInlineChars,
};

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
			<RowList data={{ "data-pi-roam-websearch-make": "" }}>
				{WEB_SEARCH_TOOLS.map((tool) => (
					<CheckRow
						checked={!fields.disabled.includes(tool)}
						data={{ "data-pi-roam-websearch-switch": tool }}
						description={TOOL_NOTES[tool] === undefined ? undefined : t(TOOL_NOTES[tool])}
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
			<RowList data={{ "data-pi-roam-websearch-make-provider": "" }}>
				<ProviderPick
					blocked={blocked}
					value={fields.provider}
					onPick={blocked ? undefined : (provider) => setFields({ ...fields, provider })}
				/>
			</RowList>
		</>
	);
}

/** The user's Preferences section: the Pi-wide Web Search settings, found at Pi. */
export function WebSearchToolsPreferences() {
	return <WebSearchToolsPreferencesAt workspace={PI_WORKSPACE} />;
}

/** The Preferences settings at one workspace, which tests pass explicitly. */
export function WebSearchToolsPreferencesAt({ workspace }: { readonly workspace: WorkspaceId }) {
	const { t } = useMessages(messages);
	const rows = useThings(workspace, { kind: WebSearchToolsKind });
	const row = rows.kind === "ready" ? rows.rows.find((found) => found.kind === WebSearchToolsKind.name) : undefined;
	const hold = useThing(WebSearchToolsKind, workspace, row?.thing as WebSearchToolsId | undefined, []);
	let body: ReactNode;
	if (rows.kind === "loading" || (row !== undefined && hold.kind === "loading")) {
		body = <RowNote>{t("preferenceLoading")}</RowNote>;
	} else if (rows.kind === "failed") {
		body = <ErrorLine text={rows.error} />;
	} else if (hold.kind === "failed") {
		body = <ErrorLine text={hold.error} />;
	} else if (hold.kind !== "ready") {
		body = <RowNote>{t("preferenceUnavailable")}</RowNote>;
	} else {
		body = <WebSearchToolsSettings held={hold.held} readOnly={false} />;
	}
	return (
		<Stack
			data-pi-roam-websearch-preferences=""
			gap="medium"
			style={{ paddingBlockStart: "var(--semantic-dimension-space-padding-medium)" }}
		>
			<RowNote>{t("preferenceLead")}</RowNote>
			{body}
		</Stack>
	);
}

/** The Settings part: shown to a reader (Read), changed by a caller with Edit unless the screen shows it from above. */
export function WebSearchToolsSettings({ held, readOnly }: Pick<Settings, "held" | "readOnly">) {
	const { t } = useMessages(messages);
	const disabled = useWatch(held.can.read?.disabled);
	const provider = useWatch(held.can.read?.provider);
	const searxngUrl = useWatch(held.can.read?.searxngUrl);
	const maxInlineChars = useWatch(held.can.read?.maxInlineChars);
	const proxy = useWatch(held.can.read?.proxy);
	const ssrfAllowRanges = useWatch(held.can.read?.ssrfAllowRanges);
	const cloudflareAccountId = useWatch(held.can.read?.cloudflareAccountId);
	const ninerouterUrl = useWatch(held.can.read?.ninerouterUrl);
	const degoogUrl = useWatch(held.can.read?.degoogUrl);
	const customSearchProviders = useWatch(held.can.read?.customSearchProviders);
	const providerBaseUrls = useWatch(held.can.read?.providerBaseUrls);
	const browserCookies = useWatch(held.can.read?.browserCookies);
	const reviewSummaries = useWatch(held.can.read?.reviewSummaries);
	const keyed = useWatch(held.can.read?.keyed);
	const [keyFilter, setKeyFilter] = useState("");
	const edit = readOnly ? undefined : held.can.edit;
	if (
		disabled === undefined ||
		provider === undefined ||
		searxngUrl === undefined ||
		maxInlineChars === undefined ||
		proxy === undefined ||
		ssrfAllowRanges === undefined ||
		cloudflareAccountId === undefined ||
		ninerouterUrl === undefined ||
		degoogUrl === undefined ||
		customSearchProviders === undefined ||
		providerBaseUrls === undefined ||
		browserCookies === undefined ||
		reviewSummaries === undefined ||
		keyed === undefined
	)
		return null;
	const advancedSettings = [
		{
			dataKey: "data-pi-roam-websearch-proxy",
			field: "proxy",
			label: t("proxyLabel"),
			note: t("proxyNote"),
			placeholder: "http://127.0.0.1:7890",
			value: proxy,
		},
		{
			dataKey: "data-pi-roam-websearch-ssrf",
			field: "ssrfAllowRanges",
			label: t("ssrfLabel"),
			note: t("ssrfNote"),
			placeholder: "198.18.0.0/15",
			value: ssrfAllowRanges,
		},
		{
			dataKey: "data-pi-roam-websearch-cloudflare",
			field: "cloudflareAccountId",
			label: t("cloudflareAccountLabel"),
			note: t("cloudflareAccountNote"),
			placeholder: "",
			value: cloudflareAccountId,
		},
		{
			dataKey: "data-pi-roam-websearch-ninerouter",
			field: "ninerouterUrl",
			label: t("ninerouterLabel"),
			note: t("ninerouterNote"),
			placeholder: "https://your-router/v1",
			value: ninerouterUrl,
		},
		{
			dataKey: "data-pi-roam-websearch-degoog",
			field: "degoogUrl",
			label: t("degoogLabel"),
			note: t("degoogNote"),
			placeholder: "https://degoog.org",
			value: degoogUrl,
		},
		{
			dataKey: "data-pi-roam-websearch-custom",
			field: "customSearchProviders",
			label: t("customProvidersLabel"),
			note: t("customProvidersNote"),
			placeholder: "",
			value: customSearchProviders,
		},
		{
			dataKey: "data-pi-roam-websearch-base-urls",
			field: "providerBaseUrls",
			label: t("providerBaseUrlsLabel"),
			note: t("providerBaseUrlsNote"),
			placeholder: "",
			value: providerBaseUrls,
		},
		{
			dataKey: "data-pi-roam-websearch-browser-cookies",
			field: "browserCookies",
			label: t("browserCookiesLabel"),
			note: t("browserCookiesNote"),
			placeholder: "on",
			value: browserCookies,
		},
	] as const satisfies readonly {
		readonly dataKey: string;
		readonly field: TextSettingField;
		readonly label: string;
		readonly note: string;
		readonly placeholder: string;
		readonly value: string;
	}[];
	const filter = keyFilter.trim().toLowerCase();
	const shownKeys =
		filter === ""
			? SECRET_NAMES
			: SECRET_NAMES.filter((provider) => {
					const title = provider === "github" ? t("githubTitle") : PROVIDER_TITLES[provider];
					const words = [provider, title, t(KEY_LABELS[provider])].join(" ").toLowerCase();
					return filter.split(/\s+/).every((word) => words.includes(word));
				});
	return (
		<Stack data-pi-roam-websearch-settings gap="xxSmall">
			<RowNote>{t("toolsNote")}</RowNote>
			<SwitchRows disabled={disabled} edit={edit} held={held} />
			<RowList data={{ "data-pi-roam-websearch-settings": "" }}>
				<ProviderRow edit={edit} held={held} provider={provider} />
				<TextSettingRow
					dataKey="data-pi-roam-websearch-searxng"
					edit={edit}
					field="searxngUrl"
					held={held}
					label={t("searxngLabel")}
					note={t("searxngNote")}
					placeholder={t("searxngPlaceholder")}
					value={searxngUrl}
				/>
				<LimitSetting edit={edit} held={held} value={maxInlineChars} />
				<ReviewSummariesRow edit={edit} held={held} value={reviewSummaries} />
				{advancedSettings.map((setting) => (
					<TextSettingRow key={setting.field} edit={edit} held={held} {...setting} />
				))}
			</RowList>
			<RowHeading>{t("keysHeading")}</RowHeading>
			<RowNote>{t("keysNote")}</RowNote>
			<SearchField
				autoFocus={false}
				clearLabel={t("keyFilterClear")}
				data={{ "data-pi-roam-websearch-key-filter": "" }}
				onChange={setKeyFilter}
				placeholder={t("keyFilterPlaceholder")}
				value={keyFilter}
			/>
			{shownKeys.length === 0 ? (
				<RowNote>{t("keyFilterEmpty", keyFilter.trim())}</RowNote>
			) : (
				<div
					data-pi-roam-websearch-keys=""
					style={{
						alignItems: "start",
						columnGap: "24px",
						display: "grid",
						gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 300px), 1fr))",
						width: "100%",
					}}
				>
					{shownKeys.map((keyedProvider) => (
						<RowList data={{ "data-pi-roam-websearch-key-row": keyedProvider }} key={keyedProvider}>
							<KeyRows edit={edit} held={held} provider={keyedProvider} saved={keyed.includes(keyedProvider)} />
						</RowList>
					))}
				</div>
			)}
		</Stack>
	);
}

/** A row's action error inside the settings list, when there is one. */
function RowError({ text }: { readonly text?: string }) {
	return text === undefined ? null : (
		<li>
			<ErrorLine text={text} />
		</li>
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
		<RowList data={{ "data-pi-roam-websearch-switches": "" }}>
			{WEB_SEARCH_TOOLS.map((tool) => (
				<SwitchRow
					checked={!disabled.includes(tool)}
					data={{ "data-pi-roam-websearch-switch": tool }}
					description={TOOL_NOTES[tool] === undefined ? undefined : t(TOOL_NOTES[tool])}
					disabled={action.pending}
					key={tool}
					label={t(TOOL_LABELS[tool])}
					onChange={onSwitch === undefined ? undefined : (on) => onSwitch(tool, on)}
				/>
			))}
			<ManageRow off={disabled} onSwitch={onSwitch === undefined ? undefined : (on) => onSwitch(MANAGE, on)} />
			<RowError text={action.error} />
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
				data={{ "data-pi-roam-websearch-provider": "" }}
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
			<RowError text={action.error} />
		</>
	);
}

/** Whether auto-summary opens the review pane: a switch saved at once. */
function ReviewSummariesRow({
	value,
	edit,
	held,
}: {
	readonly value: boolean;
	readonly edit?: Edit;
	readonly held: Held;
}) {
	const action = useAction(held);
	const { t } = useMessages(messages);
	return (
		<>
			<SwitchRow
				checked={value}
				data={{ "data-pi-roam-websearch-review-summaries": "" }}
				description={t("reviewSummariesNote")}
				disabled={action.pending || edit === undefined}
				label={t("reviewSummariesLabel")}
				onChange={
					edit === undefined
						? undefined
						: (on) => void action.run((ctx) => edit.configure({ reviewSummaries: on }, ctx))
				}
			/>
			<RowError text={action.error} />
		</>
	);
}

/** A text setting typed in place, saved on Enter; blank turns it off. Errors appear below the row until retried. */
type TextSettingField =
	| "searxngUrl"
	| "proxy"
	| "ssrfAllowRanges"
	| "cloudflareAccountId"
	| "ninerouterUrl"
	| "degoogUrl"
	| "customSearchProviders"
	| "providerBaseUrls"
	| "browserCookies";

function TextSettingRow({
	field,
	value,
	label,
	note,
	placeholder,
	dataKey,
	edit,
	held,
}: {
	readonly field: TextSettingField;
	readonly value: string;
	readonly label: string;
	readonly note: string;
	readonly placeholder: string;
	readonly dataKey: string;
	readonly edit?: Edit;
	readonly held: Held;
}) {
	const action = useAction(held);
	const [draft, setDraft] = useState<string>();
	const shown = draft ?? value;
	const save = async () => {
		if (edit === undefined || draft === undefined) return;
		if (draft.trim() === value) {
			setDraft(undefined);
			return;
		}
		const sent = draft;
		const result = await action.overlap((ctx) => edit.configure({ [field]: sent }, ctx));
		if (result.kind === "done") setDraft((now) => (now === sent ? undefined : now));
	};
	return (
		<>
			<InputRow
				data={{ [dataKey]: "" }}
				description={note}
				label={label}
				placeholder={placeholder}
				value={shown}
				onChange={edit === undefined ? () => undefined : setDraft}
				onSubmit={edit === undefined ? undefined : () => void save()}
			/>
			<RowError text={action.error} />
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
				data={{ "data-pi-roam-websearch-chars": "" }}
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
			<RowError text={action.error} />
		</>
	);
}

/** A provider's mark in a quiet bordered tile. */
function ProviderTile({ provider }: { readonly provider: KeyedProvider }) {
	const color = providerColor(provider);
	return (
		<span
			aria-hidden="true"
			data-pi-roam-websearch-key-icon={provider}
			style={{
				alignItems: "center",
				blockSize: "32px",
				border: "var(--semantic-dimension-border-width-small) solid var(--semantic-color-border-secondary)",
				borderRadius: "8px",
				boxSizing: "border-box",
				color,
				display: "inline-grid",
				flex: "none",
				font: "var(--semantic-typography-ui-primary)",
				fontWeight: 600,
				inlineSize: "32px",
				justifyContent: "center",
			}}
		>
			<span
				style={{
					blockSize: "18px",
					display: "grid",
					fontSize: "12px",
					inlineSize: "18px",
					lineHeight: 1,
					placeItems: "center",
				}}
			>
				<ProviderMark provider={provider} />
			</span>
		</span>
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
				data={{ "data-pi-roam-websearch-key": provider }}
				description={saved ? t("keySaved") : t("keyNotSet")}
				label={
					<span style={{ alignItems: "center", display: "inline-flex", gap: "10px" }}>
						<ProviderTile provider={provider} />
						<span>{t(KEY_LABELS[provider])}</span>
					</span>
				}
				placeholder={saved ? t("keySavedPlaceholder") : t("keyPlaceholder")}
				secret
				value={draft}
				onChange={edit === undefined ? () => undefined : setDraft}
				onSubmit={edit === undefined ? undefined : () => void store()}
			/>
			<RowError text={save.error} />
			{saved && edit !== undefined ? (
				<ActionRow
					danger
					disabled={remove.pending}
					label={t("removeKey", provider === "github" ? t("githubTitle") : PROVIDER_TITLES[provider])}
					onChoose={() => void remove.run((ctx) => edit.removeKey({ provider }, ctx))}
				/>
			) : null}
			<RowError text={remove.error} />
		</>
	);
}
