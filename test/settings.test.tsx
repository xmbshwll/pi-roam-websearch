// The Settings part in a page of a real browser on a real server (`componentPage`): a switch turns one tool off,
// the SearXNG URL saves on Enter and shows normalized, an API key is typed masked, saved to Secrets and only then
// shown as saved, and Remove takes it back out.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BACKGROUND_CONTEXT as context, type WorkspaceId, withTicks } from "@earendil-works/pi-roam/v1";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { useThing } from "@earendil-works/pi-roam/v1/web";
import { waitFor } from "@testing-library/dom";
import { type WebSearchToolsId, WebSearchToolsKind } from "../contract.ts";
import { WebSearchToolsPreferencesAt, WebSearchToolsSettings } from "../settings.tsx";

/** The Settings part, held as its host holds it (this person is an Editor of Team). */
function Settings({ workspace, thing }: { readonly workspace: WorkspaceId; readonly thing: WebSearchToolsId }) {
	const hold = useThing(WebSearchToolsKind, workspace, thing, []);
	return hold.kind === "ready" ? <WebSearchToolsSettings held={hold.held} readOnly={false} /> : null;
}

/** The text field of the row marked by `marker` (the data attribute names the row or the input itself). */
function fieldOf(marker: string): HTMLInputElement {
	const found = document.querySelector<HTMLInputElement>(`[${marker}] input, input[${marker}]`);
	assert.ok(found, `no text field for ${marker}`);
	return found;
}

async function opened() {
	const page = await componentPage();
	const thing = await page.make(WebSearchToolsKind, { name: "Web Search" });
	page.render(<Settings thing={thing} workspace={page.team} />);
	await page.screen.findByRole("switch", { name: "Search the web" });
	await page.loaded();
	return { page, thing };
}

describe("the web search tools Settings part", () => {
	it("turns one tool off with its switch, leaving the others on", async () => {
		const { page } = await opened();
		const searchSwitch = await page.screen.findByRole("switch", { name: "Search the web" });
		const fetchSwitch = await page.screen.findByRole("switch", { name: /Read a web page/ });
		assert.equal(searchSwitch.getAttribute("aria-checked"), "true");
		await page.user.click(searchSwitch);
		await waitFor(() => assert.equal(searchSwitch.getAttribute("aria-checked"), "false"));
		await page.loaded();
		assert.deepEqual(
			page.calls.log.filter(({ method }) => method === "switchTool").map(({ args }) => args[0]),
			[{ tool: "search", on: false }],
		);
		assert.equal(fetchSwitch.getAttribute("aria-checked"), "true");
	});

	it("saves the SearXNG URL on Enter and shows it normalized, refusing a bad one in place", async () => {
		const { page, thing } = await opened();
		const input = fieldOf("data-pi-roam-websearch-searxng");
		await page.user.type(input, "ftp://bad.example");
		await page.user.keyboard("{Enter}");
		await waitFor(() =>
			assert.match(document.querySelector("[data-error-line]")?.textContent ?? "", /is not an http\(s\) URL/),
		);
		await page.loaded();
		// Refused on the server: nothing was written.
		const held = withTicks(
			await page.host.get(WebSearchToolsKind.contract, { workspace: page.team, thing }, context),
			"read",
		);
		assert.equal(held?.searxngUrl.value, "", "nothing configured for a bad URL");
		await page.user.clear(input);
		await page.user.type(input, "https://search.example.com/searxng/");
		await page.user.keyboard("{Enter}");
		await waitFor(() => assert.equal(input.value, "https://search.example.com/searxng"));
		await page.loaded();
		assert.equal(held?.searxngUrl.value, "https://search.example.com/searxng");
		assert.ok(input.value === "https://search.example.com/searxng", "the field shows the normalized URL");
		assert.deepEqual(
			page.calls.log.filter(({ method }) => method === "configure").map(({ args }) => args[0]),
			[{ searxngUrl: "ftp://bad.example" }, { searxngUrl: "https://search.example.com/searxng/" }],
		);
	});

	it("saves an API key masked, marks its provider saved, and removes it again", async () => {
		const { page } = await opened();
		const input = fieldOf('data-pi-roam-websearch-key="brave"');
		assert.equal(input.type, "password", "typed masked");
		assert.ok(
			document.querySelector('[data-pi-roam-websearch-key-icon="brave"]'),
			"the key row has its provider mark",
		);
		assert.ok(
			document.querySelector('[data-pi-roam-websearch-key-icon="parallel"]'),
			"a provider without a drawn mark falls back to a tile",
		);
		await page.user.type(input, "brave-secret-key");
		await page.user.keyboard("{Enter}");
		await waitFor(() => assert.equal(input.value, ""));
		await page.loaded();
		const setKey = page.calls.log.filter(({ method }) => method === "setKey");
		assert.equal(setKey.length, 1);
		assert.deepEqual(setKey[0]!.args[0], { provider: "brave", value: "brave-secret-key" });
		assert.ok(await page.screen.findByText("Saved on this Pi"));
		const remove = await page.screen.findByRole("button", { name: "Remove Brave Search key" });
		await page.user.click(remove);
		await waitFor(() =>
			assert.equal(
				page.calls.log.some(({ method }) => method === "removeKey"),
				true,
			),
		);
		await page.loaded();
		await waitFor(() => assert.equal(document.body.textContent?.includes("Saved on this Pi"), false));
		assert.ok(page.screen.getAllByText("No key saved").length >= 1, "providers without a key say so");
	});

	it("filters the provider keys from the section search field", async () => {
		const { page } = await opened();
		const filter = await page.screen.findByPlaceholderText("Find a search provider…");
		await page.user.type(filter, "parallel");
		await waitFor(() => assert.ok(document.querySelector('[data-pi-roam-websearch-key="parallel"]')));
		assert.equal(document.querySelector('[data-pi-roam-websearch-key="brave"]'), null);
		await page.user.clear(filter);
		await page.user.type(filter, "zzzz");
		await waitFor(() => assert.match(document.body.textContent ?? "", /No search providers match/));
		assert.equal(document.querySelector("[data-pi-roam-websearch-key]"), null);
	});

	it("renders the Pi-wide settings in Your preferences", async () => {
		const page = await componentPage();
		await page.make(WebSearchToolsKind, { name: "Web Search" });
		page.render(<WebSearchToolsPreferencesAt workspace={page.team} />);
		await page.screen.findByRole("switch", { name: "Search the web" });
		await page.loaded();
		assert.ok(document.querySelector("[data-pi-roam-websearch-preferences]"));
		assert.ok(
			document.querySelector('[data-pi-roam-websearch-key-icon="exa"]'),
			"preferences show the key rows with marks",
		);
	});
});
