// The web search tools on the page: the kind's Settings part and make form (configuration, no views), its made-step
// and its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { SearchIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { SessionParts, sidePart } from "@earendil-works/pi-roam/v1/web/transcript";
import { WebSearchToolsKind } from "./contract.ts";
import { CuratorPane } from "./contract.web.ts";
import { CuratorHeader, CuratorPaneView } from "./curator.tsx";
import { messages } from "./messages.ts";
import { webSearchPlugin } from "./plugin.ts";
import { WebSearchToolsMake, WebSearchToolsSettings } from "./settings.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, WebSearchToolsKind, {
		title: messages.message("kindTitle"),
		icon: SearchIcon,
		views: [],
		configuration: true,
		make: { component: WebSearchToolsMake },
		settings: { component: WebSearchToolsSettings },
		hiddenLine: messages.message("hiddenLine"),
	});
	self.contribute(Translations, messages.translations);
	self.contribute(SessionParts, [
		{
			slot: "header",
			part: webSearchPlugin.id("curator-header"),
			component: CuratorHeader,
		},
		sidePart({
			token: CuratorPane,
			title: messages.message("curatorTitle"),
			icon: SearchIcon,
			component: CuratorPaneView,
			placement: "beside",
			opens: "menu",
			tabs: "one",
			keepMounted: true,
		}),
	]);
});
