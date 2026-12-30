// The curator pane and header button: a session's waiting summary-review search shown in the side area for the person
// to edit the summary, keep or drop sources, add searches, regenerate the summary, then Approve or Cancel.

import { Button, Checkbox, Input, Stack, Text, TextArea } from "@earendil-works/elanor-react";
import type { Context } from "@earendil-works/pi-roam/v1";
import { ErrorLine, type Held, NotAvailable, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type SessionPartProps, type SidePartProps, useSessionSide } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useState } from "react";
import {
	type CuratorDraft,
	type CuratorFinishedStatus,
	type CuratorHistoryEntry,
	type CuratorQuery,
	CuratorSession,
	type CuratorStatus,
} from "./contract.ts";
import { CuratorPane } from "./contract.web.ts";
import { messages } from "./messages.ts";
import { PROVIDER_CHOICES, PROVIDER_TITLES, type ProviderChoice, type ProviderId } from "./provider-meta.ts";

/** The status text's message key, by review status. */
const STATUS_KEYS = {
	review: "curatorWaiting",
	submitted: "curatorSubmitted",
	cancelled: "curatorCancelled",
	expired: "curatorExpired",
} as const satisfies Record<CuratorStatus, string>;

const HISTORY_KEYS = {
	submitted: "curatorHistorySubmitted",
	cancelled: "curatorHistoryCancelled",
	expired: "curatorHistoryExpired",
} as const satisfies Record<CuratorFinishedStatus, string>;

/** A provider's title as people read it, or its id for a custom provider; blank when omitted. */
function providerLabel(provider: string | undefined): string {
	if (provider === undefined || provider === "") return "";
	if (Object.hasOwn(PROVIDER_TITLES, provider)) return PROVIDER_TITLES[provider as ProviderId];
	return provider;
}

/** The header button: shows while a review waits in this session and opens the review pane. */
export function CuratorHeader({ session }: SessionPartProps) {
	const hold = useHeld(CuratorSession, { session }, ["draft"]);
	const side = useSessionSide();
	const { t } = useMessages(messages);
	if (side === undefined || hold.kind !== "ready") return null;
	const draft = hold.held.data.draft;
	if (draft === null || draft.status !== "review") return null;
	return (
		<Button data-pi-roam-websearch-curator-open="" hierarchy="secondary" onClick={() => side.open(CuratorPane)}>
			{t("curatorHeader")}
		</Button>
	);
}

/** The side pane: the session's curator draft, or an empty note when nothing waits. */
export function CuratorPaneView({ session }: SidePartProps<undefined>) {
	const hold = useHeld(CuratorSession, { session }, ["draft", "history"]);
	const { t } = useMessages(messages);
	switch (hold.kind) {
		case "loading":
			return null;
		case "unavailable":
			return <NotAvailable />;
		case "failed":
			return <ErrorLine text={hold.error} />;
		case "ready": {
			const { draft, history } = hold.held.data;
			if (draft === null) {
				return (
					<Stack data-pi-roam-websearch-curator="" gap="small">
						<Text>{t("curatorEmpty")}</Text>
						<CuratorHistoryList history={history} />
					</Stack>
				);
			}
			return <CuratorReady draft={draft} held={hold.held} history={history} />;
		}
	}
}

/** The live review wired to the session's curator object. */
function CuratorReady({
	draft,
	held,
	history,
}: {
	readonly draft: CuratorDraft;
	readonly held: Held<typeof CuratorSession, ["draft"]>;
	readonly history: readonly CuratorHistoryEntry[];
}) {
	const action = useAction(held);
	const quick = useAction();
	const plain = held.plain;
	const run = (call: (ctx: Context) => Promise<unknown>): void => {
		void action.run(call);
	};
	const overlap = (call: (ctx: Context) => Promise<unknown>): void => {
		void quick.overlap(call);
	};
	const error = action.error ?? quick.error;
	const addSearch = (query: string, provider: string | undefined): void =>
		run((ctx) =>
			plain.addSearch!({ query, ...(provider === undefined || provider === "auto" ? {} : { provider }) }, ctx),
		);
	const toggleResult = (queryId: string, index: number, selected: boolean): void =>
		overlap((ctx) => plain.setSelected!({ queryId, index, selected }, ctx));
	const saveSummary = (text: string): void => overlap((ctx) => plain.setSummary!({ text }, ctx));
	const regenerate = (): void => run((ctx) => plain.regenerate!({}, ctx));
	const submit = (summary: string): void => run((ctx) => plain.submit!({ summary }, ctx));
	const cancel = (): void => run((ctx) => plain.cancel!({}, ctx));
	const dismiss = (): void => run((ctx) => plain.dismiss!({}, ctx));
	return (
		<CuratorPanel
			draft={draft}
			error={error}
			history={history}
			pending={action.pending}
			onAddSearch={addSearch}
			onCancel={cancel}
			onDismiss={dismiss}
			onRegenerate={regenerate}
			onSaveSummary={saveSummary}
			onSubmit={submit}
			onToggleResult={toggleResult}
		/>
	);
}

/** What the presentational review pane takes (also used by its page test). */
export type CuratorPanelProps = {
	readonly draft: CuratorDraft;
	readonly history?: readonly CuratorHistoryEntry[];
	readonly pending?: boolean;
	readonly error?: string | undefined;
	readonly onAddSearch?: (query: string, provider: string | undefined) => void;
	readonly onToggleResult?: (queryId: string, index: number, selected: boolean) => void;
	readonly onSaveSummary?: (text: string) => void;
	readonly onRegenerate?: () => void;
	readonly onSubmit?: (summary: string) => void;
	readonly onCancel?: () => void;
	readonly onDismiss?: () => void;
};

/** The review pane drawn from a draft: queries and selectable sources, add a search, edit and approve the summary. */
export function CuratorPanel({
	draft,
	history = [],
	pending = false,
	error,
	onAddSearch,
	onToggleResult,
	onSaveSummary,
	onRegenerate,
	onSubmit,
	onCancel,
	onDismiss,
}: CuratorPanelProps) {
	const { t } = useMessages(messages);
	const [summary, setSummary] = useState(draft.summary);
	const [query, setQuery] = useState("");
	const [provider, setProvider] = useState<ProviderChoice>("auto");
	useEffect(() => {
		setSummary(draft.summary);
	}, [draft.summary]);
	const done = draft.status !== "review";
	const addQuery = (): void => {
		const trimmed = query.trim();
		if (trimmed === "") return;
		onAddSearch?.(trimmed, provider);
		setQuery("");
	};
	return (
		<Stack data-pi-roam-websearch-curator={draft.status} gap="small">
			<Stack direction="row" gap="small">
				<Text data-pi-roam-websearch-curator-status="">{t(STATUS_KEYS[draft.status])}</Text>
				<Text>{t("curatorQueryCount", draft.queries.length)}</Text>
			</Stack>
			{done ? (
				<Stack gap="small">
					<Text>{t("curatorSummary")}</Text>
					<Text data-pi-roam-websearch-curator-final="">{draft.summary}</Text>
					<Button data-pi-roam-websearch-curator-dismiss="" hierarchy="tertiary" onClick={() => onDismiss?.()}>
						{t("curatorDismiss")}
					</Button>
				</Stack>
			) : (
				<>
					{draft.queries.map((each) => (
						<CuratorQueryCard key={each.id} onToggleResult={onToggleResult} query={each} />
					))}
					<Stack direction="row" gap="xSmall" data-pi-roam-websearch-curator-add="">
						<Input
							aria-label={t("curatorAddPlaceholder")}
							data-pi-roam-websearch-curator-query-input=""
							onChange={(event) => setQuery(event.target.value)}
							placeholder={t("curatorAddPlaceholder")}
							value={query}
						/>
						<select
							aria-label={t("curatorProviderLabel")}
							data-pi-roam-websearch-curator-provider=""
							onChange={(event) => setProvider(event.target.value as ProviderChoice)}
							value={provider}
						>
							{PROVIDER_CHOICES.map((id) => (
								<option key={id} value={id}>
									{id === "auto" ? t("providerAuto") : PROVIDER_TITLES[id]}
								</option>
							))}
						</select>
						<Button
							data-pi-roam-websearch-curator-add-button=""
							disabled={pending || query.trim() === ""}
							onClick={addQuery}
						>
							{t("curatorAdd")}
						</Button>
					</Stack>
					<Stack gap="xxSmall">
						<Text>
							{t("curatorSummary")}
							{draft.summaryEdited ? ` (${t("curatorEdited")})` : ""}
						</Text>
						<TextArea
							aria-label={t("curatorSummary")}
							data-pi-roam-websearch-curator-summary=""
							onBlur={() => {
								if (summary !== draft.summary) onSaveSummary?.(summary);
							}}
							onChange={(event) => setSummary(event.target.value)}
							rows={8}
							value={summary}
						/>
						<Button
							data-pi-roam-websearch-curator-regenerate=""
							disabled={pending || draft.regenerateRequested}
							hierarchy="tertiary"
							onClick={() => onRegenerate?.()}
						>
							{draft.regenerateRequested ? t("curatorRegenerating") : t("curatorRegenerate")}
						</Button>
					</Stack>
					<Stack direction="row" gap="xSmall">
						<Button
							data-pi-roam-websearch-curator-approve=""
							disabled={pending}
							onClick={() => onSubmit?.(summary)}
						>
							{t("curatorApprove")}
						</Button>
						<Button
							data-pi-roam-websearch-curator-cancel=""
							disabled={pending}
							hierarchy="tertiary"
							onClick={() => onCancel?.()}
						>
							{t("curatorCancel")}
						</Button>
					</Stack>
				</>
			)}
			{error ? <ErrorLine text={error} /> : null}
			<CuratorHistoryList history={history} />
		</Stack>
	);
}

/** Past reviews kept for this session, newest first. */
function CuratorHistoryList({ history }: { readonly history: readonly CuratorHistoryEntry[] }) {
	const { t } = useMessages(messages);
	if (history.length === 0) return null;
	return (
		<Stack data-pi-roam-websearch-curator-history="" gap="xSmall">
			<Text>{t("curatorHistory")}</Text>
			{history.map((entry) => (
				<Stack key={entry.id} data-pi-roam-websearch-curator-history-entry={entry.id} gap="xxSmall">
					<Stack direction="row" gap="small">
						<Text>{t(HISTORY_KEYS[entry.status])}</Text>
						<Text>{t("curatorQueryCount", entry.queries.length)}</Text>
					</Stack>
					<Text>{entry.summary}</Text>
				</Stack>
			))}
		</Stack>
	);
}

/** One query's card: its status, answer and selectable results. */
function CuratorQueryCard({
	query,
	onToggleResult,
}: {
	readonly query: CuratorQuery;
	readonly onToggleResult?: (queryId: string, index: number, selected: boolean) => void;
}) {
	const { t } = useMessages(messages);
	const selected = query.results.filter((result) => result.selected).length;
	const provider = providerLabel(query.provider);
	const waiting = query.status === "pending" || query.status === "searching";
	return (
		<Stack data-pi-roam-websearch-curator-query={query.id} gap="xxSmall">
			<Stack direction="row" gap="small">
				<Text>{query.query}</Text>
				{provider === "" ? null : <Text>{provider}</Text>}
				{query.by === "person" ? <Text>{t("curatorAddedByPerson")}</Text> : null}
			</Stack>
			{waiting ? (
				<Text>{t("curatorSearching")}</Text>
			) : (
				<>
					<Text>{t("curatorSelected", selected, query.results.length)}</Text>
					{query.answer !== undefined && query.answer.trim() !== "" ? <Text>{query.answer}</Text> : null}
					{query.error !== undefined && query.results.length === 0 ? (
						<Text data-pi-roam-websearch-curator-error="">{query.error}</Text>
					) : null}
					{query.results.length === 0 && query.error === undefined ? <Text>{t("curatorNoResults")}</Text> : null}
					{query.results.map((result, index) => (
						<Stack key={`${query.id}:${index}`} direction="row" gap="xSmall">
							<Checkbox.Root
								aria-label={result.title || result.url}
								checked={result.selected}
								data-pi-roam-websearch-curator-result={`${query.id}:${index}`}
								onCheckedChange={(checked) => onToggleResult?.(query.id, index, checked === true)}
							>
								<Checkbox.Indicator>✓</Checkbox.Indicator>
							</Checkbox.Root>
							<Stack gap="xxSmall">
								<a data-pi-roam-websearch-curator-link="" href={result.url} rel="noreferrer" target="_blank">
									{result.title || result.url}
								</a>
								{result.snippet === "" ? null : <Text>{result.snippet}</Text>}
							</Stack>
						</Stack>
					))}
				</>
			)}
		</Stack>
	);
}
