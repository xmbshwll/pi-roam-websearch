## [0.1.0]

### Added

- First version, adapted from [pi-web-access](https://github.com/nicobailon/pi-web-access) (MIT, (c) Nico Bailon).
- The web search tools kind (`xmbshwll.web-search.tools`, seeded in Pi, overridable per place) with the agent tools
  `search`, `fetch` and `content` (behind code mode as `xmbshwll__web_search__tools__search`, `__fetch`, `__content`),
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
