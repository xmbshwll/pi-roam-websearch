// The curator pane's name on the page: its side entry in SessionParts.

import { plugin } from "@earendil-works/pi-roam/v1/web";

const webSearchWeb = plugin("xmbshwll.web-search");

/** The Web Search review pane, a side entry of `SessionParts` for session `session`'s curator draft. */
export const CuratorPane = webSearchWeb.sidePart<undefined>("curator");
