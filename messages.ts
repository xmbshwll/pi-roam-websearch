// The plugin's texts people read: its tools kind's labels in Settings and its ticks' names in roles.

import { webSearchPlugin } from "./plugin.ts";

/** The plugin's texts, by key. */
export const messages = webSearchPlugin.messages({
	en: {
		kindTitle: "Web Search",
		// What hiding the kind from above means at a place (`thingPage`'s `hiddenLine`).
		hiddenLine: "Disabled here: agents here and below get no web search tools.",
		tickRead: "See which web search tools are on and how they are set",
		tickUse: "Use the web search tools switched on",
		tickEdit: "Switch web search tools, change their settings and API keys",
		// The note above the switches.
		toolsNote: "Agents can search the web and read pages with these tools.",
		toolSearch: "Search the web",
		toolFetch: "Read a web page",
		toolFetchLine: "HTML, text and PDF pages; private and loopback addresses are refused.",
		toolContent: "Read more of earlier results",
		toolContentLine: "Pages and result lists kept by this session, by their responseId.",
		// The provider setting.
		providerLabel: "Search provider",
		providerAuto: "Auto",
		providerNote:
			"Auto tries a configured SearXNG first, then Exa (an API key, else its free endpoint), keyed providers, and DuckDuckGo last. A tool call can name another provider.",
		// SearXNG.
		searxngLabel: "SearXNG instance URL",
		searxngPlaceholder: "https://search.example.com",
		searxngNote: "Optional: a SearXNG instance that answers its JSON API, tried first by Auto.",
		searxngInvalid: "Enter an http(s) URL of a SearXNG instance, or leave it blank.",
		// Inline size limit.
		maxInlineCharsLabel: "Characters shown per page",
		maxInlineCharsLine: "More is kept for the content tool; agents can page through it by responseId.",
		chars: (count: number) => `${count.toLocaleString("en-US")} characters`,
		// API keys.
		keysHeading: "Provider API keys",
		keysNote:
			"Optional. Keys are kept in this Pi's secret vault and used only for searches with that provider. Exa works without a key through its free endpoint; DuckDuckGo needs none.",
		keyExa: "Exa API key",
		keyBrave: "Brave Search API key",
		keyTavily: "Tavily API key",
		keyPerplexity: "Perplexity API key",
		keyJina: "Jina API key",
		keyFirecrawl: "Firecrawl API key",
		keySaved: "Saved on this Pi",
		keyNotSet: "No key saved",
		keyPlaceholder: "Paste a key and press Enter",
		keySavedPlaceholder: "Type a new key to replace the saved one",
		removeKey: (provider: string) => `Remove ${provider} key`,
		remove: "Remove",
	},
});
