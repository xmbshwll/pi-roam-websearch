// The curator's server-side contracts: a local store per session (shared by the waiting tool call and the remote view)
// and the remote session view's admission. Data only; `curator.ts` serves them.

import { arr, int, keyed, method, nul, obj, SessionId, str, union } from "@earendil-works/pi-roam/v1";
import {
	CuratorAddSearchArgs,
	CuratorBeginArgs,
	CuratorDraft,
	CuratorFinishQueryArgs,
	CuratorFinishRegenerateArgs,
	CuratorHistoryEntry,
	CuratorSetSelectedArgs,
	CuratorSetSummaryArgs,
	CuratorSnapshot,
	CuratorSubmitArgs,
} from "./contract.ts";
import { webSearchPlugin } from "./plugin.ts";

/** The curator's shared store for session `session`: its draft state and the methods that change it. */
export const CuratorStore = webSearchPlugin.local("curator-store", {
	version: 1,
	params: { session: SessionId },
	members: {
		draft: union([nul(), CuratorDraft]),
		/** Starts a review, replacing any earlier draft of this session. */
		begin: method(CuratorBeginArgs, CuratorSnapshot),
		/** The current draft and change count. */
		snapshot: method(obj({}), CuratorSnapshot),
		/** The waiting tool call marks a person-added query as searching. */
		startQuery: method(obj({ id: str() }), nul()),
		/** The waiting tool call records a person-added query's answer. */
		finishQuery: method(CuratorFinishQueryArgs, nul()),
		/** The person adds a query; answers its id. */
		addSearch: method(CuratorAddSearchArgs, str()),
		/** Keeps or drops one result. */
		setSelected: method(CuratorSetSelectedArgs, nul()),
		/** Saves an edited summary. */
		setSummary: method(CuratorSetSummaryArgs, nul()),
		/** Asks for a regenerated summary. */
		requestRegenerate: method(obj({}), nul()),
		/** Records a regenerated summary. */
		finishRegenerate: method(CuratorFinishRegenerateArgs, nul()),
		/** Approves the review (with a final summary text when given). */
		submit: method(CuratorSubmitArgs, nul()),
		/** Cancels a waiting review. */
		cancel: method(obj({}), nul()),
		/** Ends a review that ran out of time. */
		expire: method(obj({}), nul()),
		/** Clears a finished review. */
		dismiss: method(obj({}), nul()),
		/** Waits until the store changes past `since`, answering the new revision (rejects when the context ends). */
		waitChange: method(obj({ since: int({ min: 0 }) }), int()),
	},
});

const CuratorHistorySchema = obj({ entries: arr(CuratorHistoryEntry) });

/** The content of one session's persisted review history, keyed by session id. */
export const CuratorHistoryDoc = webSearchPlugin.document("curator-history", {
	schema: CuratorHistorySchema,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ({ entries: [] }),
	checkpointWhen: () => true,
});

/** The shared, persisted curator history store: one document per session, 20 most recent reviews kept. */
export const CuratorHistoryStore = webSearchPlugin.local("curator-history-store", {
	version: 1,
	params: {},
	members: {
		history: keyed(CuratorHistorySchema),
		append: method(obj({ session: SessionId, entry: CuratorHistoryEntry }), nul()),
	},
});
