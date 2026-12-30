// The web search tools on the page: the kind's Settings part and make form (configuration, no views), its made-step
// and its texts.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { SearchIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { WebSearchToolsKind } from "./contract.ts";
import { messages } from "./messages.ts";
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
});
