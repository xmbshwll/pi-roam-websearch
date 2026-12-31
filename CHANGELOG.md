## [0.4.0]

### Added

- **Web Search in Your preferences**: the person's own Preferences modal now has a **Web Search** section with the Search icon. It shows the Pi-wide Web Search settings from Pi, so the tool switches, provider choice, networking options and API keys can be changed without opening Global settings.
- **Provider marks on API-key rows**: every API-key row now starts with a quiet bordered tile carrying the provider's mark (Exa, Brave, Tavily, Perplexity, Jina, Firecrawl, OpenAI, Gemini, xAI, Mistral, DeepSeek, Ollama, Kagi, Cloudflare, GitHub, Z.ai and Bocha), with colored initial tiles for the remaining providers. The marks are inline SVG; settings load no remote assets.
- **Two-column key layout and provider filter**: on wide panes the API-key rows are arranged two per row (one per row on narrow screens) to use the available width, with a **Find a search provider…** field above them. The filter matches provider ids, titles and key labels, shows an empty-state note when nothing matches, and can be cleared with its clear button or Escape. Key placeholders were shortened to fit the narrower columns.

### Changed

- **Settings live in Preferences**: the Web Search settings form was removed from the Web Search Agent tools page, so the controls are no longer duplicated under Global → Agent tools. The full settings remain in **Your preferences → Web Search**; the Agent tools page keeps its kind identity, override make form and hidden-state line.
- `WebSearchToolsSettings` now takes only the `held` and `readOnly` props it uses, so the Preferences section can render the same Settings part directly.

## [0.3.2]

### Changed

- **Scoped npm package**: published as `@xmbshwll/pi-roam-websearch` instead of the unscoped `pi-roam-websearch`, which was too close to other npm packages. The Pi plugin name, agent tools, and MCP bin are unchanged.

## [0.3.1]

### Added

- **Pi sign-ins in the standalone MCP server**: `openai-codex` and `kimi-coding` now work outside Pi Roam sessions. The MCP server asks the Pi CLI for an OAuth bearer token (`pi auth print-bearer-token`), using the `~/.pi/agent/auth.json` sign-ins from `pi auth login openai-codex` / `pi auth login kimi-coding`, and discovers available sign-ins with `pi auth check`. `PI_ROAM_MCP_PI_BIN` overrides the CLI path.

### Changed

- **Generic naming**: the plugin is now `pi-roam-websearch`, its agent tools are `pi_roam_websearch__tools__*`, and the npm package is `pi-roam-websearch`; author- and repository-specific metadata was removed so anyone can install and publish it.
- **README**: rewritten as a concise, user-oriented guide covering what the plugin offers, the tools, providers, settings, install and the standalone MCP server.

## [0.3.0]

### Added

- **Automatic review for `auto-summary`**: Settings → **Review auto-summary results** (`reviewSummaries`, on by default) makes `workflow: "auto-summary"` open the **Web Search review** pane inside a session just like `summary-review`; turning it off returns the summary immediately. The settings value schema is v7 and migrates older values, defaulting `reviewSummaries` to on.
- **Persisted review history**: the curator store keeps the last 20 finished reviews per session in a persisted Chord document (`CuratorHistoryDoc` / `CuratorHistoryStore`), surviving reloads and server restarts; the pane lists them under **Past reviews** with status, query count and summary.
- **Reviewing `source_check` claims in the pane**: `source_check` accepts `workflow: "summary-review"`; the claim opens in the pane, the person edits the rationale and keeps or drops sources, and approving rewrites the artifact's claim rationale, sources, passages (ranks renumbered) and summary, returning `review`/`reviewEdited`.

### Changed

- **Simplification pass across 0.2.0 modules**: shared provider helpers (`clip`, `httpUrl`, `mapResultEntries`, `recencyPhrase`, `responsesWebSearchTool`, `hasGeminiAccess`), shared evidence-source collection for server and MCP source checks, curator/server/UI helpers, and cleaner error/page paths; the standalone MCP server imports the summary module statically so it bundles cleanly. Custom provider names now reserve every built-in provider id, and source checks cap collected evidence at 20 sources.

## [0.2.0]

### Added

- **Curator window (Web Search review)**: `search` with `workflow: "summary-review"` inside a session waits for the person to review the summary and sources in a session side pane before the tool returns.
  - A per-session `CuratorStore` local object holds the draft (queries and selectable results, summary, edits, regeneration request, outcome); the remote `CuratorSession` view is admitted to signed-in people let in on the session's agent thing, the session's worker and the server.
  - The pane (`SessionParts` side entry "Web Search review", plus a "Review search" session header button while a review waits) shows each query's status, answer, error and results with checkboxes, an "Add search" row with provider picker, an editable summary, "Regenerate summary", "Approve and return to agent", "Cancel review" and "Clear" for a finished review.
  - While the tool call waits (15-minute deadline), it runs queries the person adds through the same settings, keys and provider chain and regenerates summaries from the selected results; approving returns the edited summary and only the selected sources (`review: "approved"`, `reviewEdited`), while cancelling or timing out returns the original answers and summary (`review: "cancelled" | "expired"`).
- **Pi sign-in as a search credential**: the `openai-codex` (ChatGPT Plus/Pro) and `kimi-coding` (Kimi Code) providers use the Pi's own model provider sign-ins from a session's agents — no API key is stored or copied. In a session's tool call the plugin reads the session's `SessionModels` list, holds the listed model providers through the public `ModelProvider` interface (`thingAs`), and asks the provider for one request's authorization with the model definition's revision; the server refreshes expired OAuth tokens. Bearers are used only against `chatgpt.com/backend-api/codex/responses` (hosted `web_search` tool, SSE parsing, `url_citation` results and `web_search_call.action.sources`) or `api.kimi.com/coding/v1/search` (`search_results`). Both are selectable as `provider` and join the `auto` chain after explicit API keys when signed in. Tokens are never stored, logged or echoed in errors.
- **Browser cookies for Gemini Web** (`gemini-web` provider): reads Google cookies from Chromium-family browsers (Chrome, Chromium, Brave, Arc, Helium on macOS; Chrome, Chromium, Brave on Linux; Chrome, Chromium, Brave, Edge on Windows), decrypting v10 values (macOS Keychain / Linux Secret Service; on Windows AES-256-GCM with the DPAPI key in `Local State`). Chrome 127+'s app-bound `v20` cookies are read by a headless copy of the installed browser on a temporary profile over its DevTools endpoint, since they cannot be decrypted outside the browser. Answers are Gemini's text; cited URLs become results. Settings gained **Browser cookies**. YouTube and local-video `prompt` fall back to Gemini Web when no Gemini API key, ADC or gateway is configured.
- **Video frame extraction**: `timestamp` ("85", "1:23", "1:23:45") or a range ("23:41-25:00") plus `frames` (1–12) on `fetch` grabs JPEG frames with ffmpeg (and yt-dlp for YouTube) as image blocks beside a description, for YouTube and local videos (local gated by Work on This device). Missing ffmpeg/ffprobe/yt-dlp get clear install hints; `FetchedPage` gained an `images` list.
- **Provider base URLs and Cloudflare AI Gateway auth for Gemini**: Settings **Provider base URLs (JSON)** maps provider ids (plus `exa-mcp`, `github`, `x`) to replacement bases; all requests rewrite through it. When `gemini` resolves to `gateway.ai.cloudflare.com`, Gemini calls authenticate with `cf-aig-authorization` from the Cloudflare token (Settings key or `CLOUDFLARE_API_KEY`).
- **Summary workflows**: `search` and `source_check` take `workflow: "auto-summary"` or `"summary-review"` (search): a model-written summary added above the numbered results — Gemini (API key or Google ADC), else OpenAI (API key), else a deterministic snippet summary with a note saying why. The summary and its author (`gemini`, `openai` or `deterministic`) are in the tool answer and structured output; `summary-review` opens the curator pane.
- **Proxies and SSRF allow ranges**: Settings **Proxy URL** (an http(s) proxy every request goes through, via curl with the URL in the environment) and **SSRF allow ranges** (comma-separated CIDRs exempt from the private-address guard, e.g. `198.18.0.0/15`).
- **Custom search providers**: `customSearchProviders` JSON defines providers by URL/method/headers/body with `{query}` and `{count}` placeholders, a dot path for results and field names; `apiKeyEnv` names a server environment variable sent as Bearer. They can be named as `provider` on `search` and `source_check`.
- **More search providers** (29 beyond the initial eight): OpenAI (Responses `web_search`), Gemini API (Google Search grounding), xAI, Mistral, DeepSeek, Ollama, Kagi, Bocha, Valyu, You.com, Linkup, Parallel, AnySearch (keyless or key), Keenable (keyless or key), Ceramic, TinyFish, Searchinfinity, Querit, Cloudflare Web Search, Tabstack Research (cited SSE report), Z.AI and Baizhi (MCP Streamable HTTP), Parallel MCP (keyless or Parallel key), degoog (public instance or self-hosted), 9router, plus Gemini Web and Pi-sign-in OpenAI Codex and Kimi Code; a per-call `model` override for model-backed providers. Settings gained **Cloudflare account ID**, **9router base URL**, **degoog base URL**, and a key row for each provider.
- **PDF text extraction**: PDFs fetched with the fetch tool come back as page-marked text (title from metadata when present, up to 200 pages) through the PDF.js build bundled in `pdf-parse`.
- **GitHub reading**: repository URLs return metadata, README and a file tree; `/blob/` URLs return the file; `/tree/` URLs list a folder; issue and pull request URLs return the post with its comments. A GitHub token in Settings (or `GITHUB_TOKEN`/`GH_TOKEN`/`gh auth token`) raises API limits and reaches private repositories.
- **YouTube**: a timestamped transcript built from the watch page's caption tracks without a key, or with `prompt` and a Gemini API key (or Gemini Web cookies) Gemini's answer about the video.
- **Images**: direct image URLs (PNG, JPEG, GIF, WebP) come back as an image block beside the text, with pixel size read from the bytes; `raw` mode still refuses them.
- **`source_check` tool** (new switch, `pi_roam_websearch__tools__source_check`): gathers evidence for a claim (up to eight queries, at most 20 deduplicated sources, optional reading of the top five pages) and returns a research artifact with sources, passages with exact offsets and SHA-256 hashes, and an assessment (never automated: `unclear` or `missing-evidence`); the JSON artifact is stored by `responseId` for the content tool.
- **Local files and local video**: `fetch` accepts local paths (`/…`, `~/…`, `file://…`) only where the session's agents hold Work on This device: images as image blocks, text, PDFs, and videos with `prompt` through the Gemini Files API (upload, wait for ACTIVE, generateContent). The standalone MCP server refuses local paths unless `PI_ROAM_MCP_ALLOW_LOCAL=1`.
- **Google ADC auth** for Gemini API calls: `authorized_user` refresh-token grants or `service_account` JWT-bearer grants from `GOOGLE_APPLICATION_CREDENTIALS` / gcloud's application_default_credentials.json when no Gemini API key is saved.
- **Standalone MCP server**: `mcp.ts` (npm bin `pi-roam-websearch-mcp`) speaks newline-delimited JSON-RPC over stdio for other agents: `web_search`, `fetch_content`, `get_search_content`, `source_check`; configured by environment variables (OPENAI_API_KEY, GEMINI_API_KEY, BRAVE_API_KEY, SEARXNG_BASE_URL, WEB_SEARCH_PROVIDER, WEB_SEARCH_PROXY, SSRF_ALLOW_RANGES, CUSTOM_SEARCH_PROVIDERS, …).
- Settings and keys value schemas carry migrations from 0.1.0, so updating needs no manual step.

### Changed

- The tools kind now knows `source_check` and `summary-review`; the Settings note and namespace description mention the new abilities.
- `fetch` takes `prompt` and `model` for YouTube video questions and `timestamp`/`frames` for frame extraction; the content tool reads stored source checks as JSON with `offset`/`limit` or `findText`.
- `search` returns review fields (`review: "approved" | "cancelled" | "expired"`, `reviewEdited`) for `summary-review`, and its text names how the summary was reviewed.
- `contract.server.ts` and `contract.web.ts` are exported from `package.json` (curator store and side-pane token).

## [0.1.0]

### Added

- First version, adapted from [pi-web-access](https://github.com/nicobailon/pi-web-access) (MIT, (c) Nico Bailon).
- The web search tools kind (`pi-roam-websearch.tools`, seeded in Pi, overridable per place) with the agent tools
  `search`, `fetch` and `content` (behind code mode as `pi_roam_websearch__tools__search`, `__fetch`, `__content`),
  one switch each plus `manage`, and its own tools `make`, `config`, `switch` and `configure`.
- Search across Exa (API key or its free MCP endpoint), Brave Search, Tavily, Perplexity, Jina, Firecrawl, a
  configured SearXNG instance and keyless DuckDuckGo, with an `auto` chain that falls through when a provider fails or
  finds nothing, and per-call `provider`, `numResults`, `recencyFilter` and `domainFilter`.
- Page fetching in `readable` mode (HTML as readable Markdown through Readability and Turndown; textual bodies as
  they are) and `raw` mode, with an SSRF guard that refuses private, loopback and link-local addresses and rechecks
  every redirect hop.
- Stored responses paged by `responseId` through the content tool: listing, slices by `offset`/`limit`, picking a
  query or URL by index or text, and `findText` matches with offsets. Bounded to 32 responses or 8 million characters
  per session worker.
- A Settings part for the tool switches, provider choice, SearXNG URL, inline character limit, and API keys kept in
  `pi.secrets` (typed masked, never shown back, removed with Remove).
- Tests: pure provider, SSRF, extraction and tool-format tests; kind server tests; an agent test with a real test
  server, worker and faux model; and a browser test of the Settings part.
