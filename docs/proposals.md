# Proposals: Pi sign-in auth and the curator window

Both pi-web-access features are now implemented (**0.2.0**, with the curator workflows completed in **0.3.0**): the first without a core change (the plugin reaches
the session's providers through the public `SessionModels` contract and `thingAs(ModelProvider)`, then calls the
interface's `authorize`); the curator window as a per-session `CuratorStore` behind a `CuratorSession` remote view, a
`SessionParts` side pane with a header button, and the waiting `summary-review` loop. The designs below stay as the
record; the last section notes what remains for later curator phases.

## 1. Sign-in auth from Pi's model provider logins (implemented in 0.2.0)

*Implementation note: instead of adding an `authorizeType` server function, the plugin reads the session's
`SessionModels` list, holds each listed provider thing through `thingAs(self, ModelProvider)`, reads its
`info.providerType` and calls the interface's `authorize({ model, revision })` with the definition's bound revision.
The standalone MCP server, outside any session or Pi Roam host, gets bearer tokens from the Pi CLI's own sign-in store
through `pi auth print-bearer-token` (`pi-cli-auth.ts`) and discovers availability through `pi auth check`.
The rest of the plugin side (Codex and Kimi request shapes, `auto` placement, official-host-only credentials, token
redaction) follows this design.*

### What pi-web-access did

It asked the Pi coding agent's `ctx.modelRegistry.getApiKeyAndHeaders(model)` for a logged-in model, which returned the
OAuth access token and headers for:

- **OpenAI Codex** (`openai-codex`, ChatGPT Plus/Pro): search is a request to the Codex Responses endpoint
  (`https://chatgpt.com/backend-api/codex/responses`) with the subscription's bearer token, `chatgpt-account-id` from
  the token's JWT, and the `web_search` tool enabled; the response's `web_search_call` items and annotations are the
  results and citations.
- **Kimi Code** (`kimi-coding`, Kimi Code plan): `POST https://api.kimi.com/coding/v1/search` with the bearer token
  from that login and an `X-Msh-Tool-Call-Id` header.

### What Pi Roam has

Pi Roam's model providers are things implementing `pi.providers.model-provider` (`pi.providers.openai-codex`,
`pi.providers.kimi-coding`, …). Each has an `authorize({ model?, revision? })` method that returns
`RequestAuth { apiKey?, headers?, baseUrl? }` and refreshes expired OAuth tokens centrally (one refresh at a time,
under a refresh lease, in `authorizeStored`). Their credentials live in Pi's secret vault and never go to a page or a
worker. The providers plugin also has an internal `ModelProviderStore` with `authorize({ provider })` and
`request({ provider, model, modelRevision })` methods, but that object is plugin-private, and the public
`ModelProvider` thing interface's `authorize` is an agents-only Use tick, not a server API another plugin can call.
`TypedModels` only exposes image and classifier models. So today the pi-roam-websearch plugin cannot ask for those tokens.

### Proposed API (in Pi Roam)

Add one server-side function to `@earendil-works/pi-roam/v1/server/providers` (in the providers plugin's
`contract.server.ts`):

```ts
/** One request's auth from the Pi's own sign-in to model provider type `providerType` (e.g. "openai-codex"), or
 *  undefined when no model provider of that type is signed in. Refreshes an expired credential, under the provider
 *  row's lease, like any model request. Throws `pi.providers.sign-in-again` when the person must sign in again. */
export function authorizeType(
  providerType: ProviderTypeId,
  options: { model?: ModelId; ctx: Ctx<PiRoamPrincipal> },
): Promise<{ provider: ProviderId; auth: RequestAuth } | undefined>;
```

Implementation inside the providers plugin:

1. Find model provider things whose `providerType` matches, preferring `keyFrom: "secret"` and `status: "signedIn"`
   (the existing `ModelProviderStore` rows hold this; reuse `ProviderRows`/`ModelProviderStore`).
2. Load the pi-ai provider with `ModelProviderTypes` and call `authorizeStored` with the same `CredentialRow` the
   provider's own `authorize` uses (Secrets + host + row lease/settle), or, for an owner's key/header source, the
   existing resolution path. The result is pi-ai's `RequestAuth`: `{ apiKey, headers, baseUrl, source }`.
3. Admission follows the caller: a person can authorize what they may use, a session's agent what the session holds
   with Use; nothing is returned to a caller without access. No token is logged (use `redactedAnswer` on errors).

Why a function on the server rather than the thing interface: it is callable from another plugin's server facet with
its `ctx`, goes through the same permission checks as the caller, and keeps the existing single-flight refresh and
failure semantics in one place. If Pi Roam would rather not add a function, the same query could be a public Chord
remote contract (a read-only `ProviderAuth.ofType({ providerType })`) or the providers plugin could export a
`ModelProviderAuth` local object; the rest of the design is the same.

### What the pi-roam-websearch plugin would do

- Add two credential providers, not API-key search providers:
  - `openai-codex`: `authorizeType("openai-codex")` → choose a Codex model from the provider's `models` (`gpt-5.x-codex`,
    falling back to a default known model), `POST https://chatgpt.com/backend-api/codex/responses` with
    `Authorization: Bearer <apiKey>`, `chatgpt-account-id` from the JWT, `OpenAI-Beta: responses=experimental`,
    `originator: codex_cli_rs`, `session_id` (a fresh UUID per call), body `{ model, instructions, input: [{ role:
    "user", content: [{ type: "input_text", text }] }], tools: [{ type: "web_search" }], tool_choice: "auto",
    stream: true }`; parse SSE `response.output_item.done` (`web_search_call.action.sources`) and
    `response.output_text.annotation.added` (`url_citation`) for results, `response.completed` for the answer text;
    map to the existing `SearchResponse { answer, results }`.
  - `kimi-coding`: `authorizeType("kimi-coding")` → `POST https://api.kimi.com/coding/v1/search` with
    `Authorization: Bearer <apiKey>` (or a bearer found in `headers`), `Content-Type: application/json`,
    `X-Msh-Tool-Call-Id: <uuid>`, body `{ query, ...domain filters }`; map the response's results to `SearchResult`.
- Provider selection: both are selectable by name (`provider: "openai-codex"`, `provider: "kimi-coding"`). In the
  `auto` chain, a signed-in subscription is tried after explicit API keys and before the keyless fallback, with
  Settings showing a read-only line ("Pi sign-in: OpenAI Codex"). A failure `pi.providers.sign-in-again` becomes a
  provider error telling the person to sign in again under Settings → Models.
- Security: tokens are only ever read into the server facet's request headers for the official hosts above.
  `providerBaseUrls`/`proxy` must not redirect a subscription credential to another host (refuse or ignore the
  override for subscription providers). Tokens are never written to Settings, tool output, cache, or logs.
- Credentials for the Pi Coding Agent CLI's standalone `~/.pi/agent/auth.json` (if it is not the same registry as Pi
  Roam's) should not be parsed or refreshed by this plugin: refresh tokens rotate, and two refreshers would fight.
  The clean path is to sign in once in Pi Roam's Settings → Models (the built-in `openai-codex` and `kimi-coding`
  provider kinds already offer those OAuth flows), which stores a credential `authorizeType` can serve. A one-time
  import from `auth.json` belongs in the providers plugin, not here.
- Tests: stub the server-side `authorizeType` (or run against a test model provider); assert request headers/body for
  both providers against the fetch stub, JWT account-id extraction, SSE parsing, and error mapping; no network.

## 2. Curator window in the Roam UI (implemented in 0.2.0, completed in 0.3.0)

*Implementation note: the draft lives in a per-session `CuratorStore` local object, viewed through the remote
`CuratorSession` (admitted from `SessionAccess`). The pane is the `CuratorPane` side entry in `SessionParts` plus a
session header button; `summary-review` waits in `runCuratorReview`, which runs the person's added searches and
summary re-regeneration through the same settings and keys. Approve, Cancel, timeout, add search, source selection,
summary regeneration, automatic review for `auto-summary` (the `reviewSummaries` setting), persisted per-session history
and `source_check` claim review (`workflow: "summary-review"`) are carried.*

### What the curator does in pi-web-access

`summary-review` searches run in the foreground while a local browser page shows each query's results as they arrive.
The person can add searches, choose a provider, untick sources, edit or regenerate the summary, then Approve (the tool
call returns the reviewed summary and selected sources to the agent) or Cancel. In this plugin today `summary-review`
generates the summary and returns it in the tool answer; there is no review surface.

### Shape in Roam

A **session side pane** (`SessionParts` side entry) is the right host: it already lives beside the transcript with a
session and conversation key, opens from the session's "+" menu or a header button, and can stay open while the
agent waits. A standalone page would lose that context; a modal would block the transcript.

1. **Contract** (`contract.ts`, plus `contract.web.ts` for the page side):
   - Remote Chord object `Curator` keyed by `{ session: SessionId, conversation: ConversationKey }`:
     - state: `{ state: "idle" | "searching" | "review" | "submitting" | "done" | "cancelled", draft?: Draft }` where
       `Draft = { id, createdAt, queries: [{ id, query, provider, status: "searching"|"ok"|"error", error?, provider
       used, answer?, results: [{ id, title, url, domain, snippet, selected }] }], summary, summaryMeta, edited,
       expiresAt }`.
     - methods (server checks the caller holds this session/workspace):
       `addSearch({ query, provider? })` (runs one search through the existing `searchQuery` and appends its
       entry), `setSelection({ queryId?, resultIds? })` (or per-result toggle), `setSummary({ text })`,
       `regenerate({ model? })` (re-runs the summary model over the selected results), `submit()`, `cancel()`.
     - Server keeps one active draft per session/conversation in the plugin's server store (Chord local data
       persisted in the plugin store) and broadcasts state changes through the remote object.
   - Access: reuse the sessions' admission (a caller sees only their sessions' drafts; `SessionAccess`/the existing
     session check used by other side panes). Drafts expire after a configurable timeout (e.g. 15 min) and on session
     end.
2. **Tool flow** (`tools.ts` / `server.ts`):
   - `search` with `workflow: "summary-review"` (and optionally `workflow: "auto-summary"` when a new Settings row
     `reviewSummaries` is on) creates a draft, runs the initial queries in parallel, builds the model (or deterministic)
     summary into `draft.summary`, sets state `"review"`, and **waits** on a promise for `submit`/`cancel`/timeout/abort.
     `ctx.abortSignal` ends the wait if the agent call is cancelled; the wait has a configurable deadline so a tool
     call cannot hang forever.
   - On `submit`, the tool returns the edited summary above the selected sources (plus a short "reviewed by person,
     edited: yes/no" line); on `cancel`/timeout it returns the deterministic summary with a note that the person did
     not review it. `addSearch` calls run the same pipeline so new queries get summaries too (summary regeneration
     offered when needed).
   - `curator` service entry in `messages.ts` for the pane title ("Web Search review"), header label and empty state.
3. **Page** (`curator.tsx`, `web.tsx`):
   - `contract.web.ts`: `export const CuratorPane = webSearchPlugin.sidePart("curator")` (a `SidePartToken`).
   - `web.tsx`: `self.contribute(SessionParts, [sidePart({ token: CuratorPane, title: messages.message("curatorTitle"),
     icon: SearchIcon, component: CuratorView, placement: "beside", opens: "menu", tabs: "one" })])` and a
     `{ slot: "header", part: "pi-roam-websearch.curator", component: CuratorHeaderButton }` that shows a "Review
     search (N)" button while a draft is waiting and calls `useSessionSide().open(CuratorPane)`; an optional
     Settings toggle "Open the review pane when a summary waits" auto-opens it on the first pending draft.
   - `CuratorView` holds the session's `Curator` object and renders with Pi Roam's page kit:
     - header: state ("Searching…", "Waiting for your review", "Reviewed"), query count, edited marker;
     - query cards: provider tag, error or result count, list of results as check rows with title (link), domain and
       snippet; a checkbox per result controls inclusion; loading placeholders while a query runs;
     - "Add a search" row: input, provider select (available providers from the tools kind config), Search button;
     - summary area: editable text area (or `TextEditor`) bound to `setSummary` with an "edited" chip, "Regenerate
       summary" button (uses the configured summary model, or a picker when several exist);
     - footer: primary "Approve and return to agent" (`submit`) and "Cancel" (`cancel`), with a confirm when there are
       unsaved edits; keyboard shortcuts (⌘/Ctrl+Enter submit, Esc cancel when idle); after submit a short "Returned to
       agent" state, then empty state ("Nothing is waiting for review").
   - Keep mounted while switching tabs (`keepMounted: true`) so an in-progress review keeps its scroll and local
     state; all state lives in the contract, so a reload of the page rejoins the same draft.
4. **Tests**:
   - Server tests: draft lifecycle (create from `summary-review`, toggle selection, edit summary, regenerate, submit
     returns edited summary + selected sources; cancel; timeout; abort); concurrent tool call waits on the draft's
     promise; new search added while waiting updates the draft; unauthorized session refused.
   - Page tests (jsdom, existing `scripts/test-page.ts` harness): render the pane with a seeded draft; check results,
     toggle a source, edit and submit send the expected calls; loading/error/empty/done states; header button opens the
     pane. No network.
5. **Phasing**: (a) read-only review + submit/cancel + selection; (b) add search, regenerate, provider picker; (c)
   Settings `reviewSummaries` (auto-review for `auto-summary`), draft history (a small list of past reviews, maybe as a
   Markdown document artifact), and reuse the pane for reviewing `source_check` claims if wanted.
