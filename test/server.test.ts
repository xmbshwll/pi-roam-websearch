// The web search tools kind on the server: its seeded thing starts with every switch on and the first values; its
// switches flip one at a time in kind order; its settings change only the fields given (and refuse a bad SearXNG URL);
// a person without Edit reads them without setter methods; and a made thing (Override here) starts from its input.

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ids, type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { type WebSearchToolsId, WebSearchToolsKind } from "../contract.ts";
import { webSearchPlugin } from "../plugin.ts";
import webSearchServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let n: KindServer<typeof WebSearchToolsKind>;
beforeEach(async () => {
	n = await kindServer(
		{ name: webSearchPlugin.name, root: ROOT, server: webSearchServer },
		WebSearchToolsKind,
		context,
	);
});
afterEach(() => n.close());

/** The one web search tools thing the plugin seeded in Pi. */
async function seeded(): Promise<WebSearchToolsId> {
	return n.host.root(async (ctx) => {
		const one = await ctx.get(OneThing, { kind: WebSearchToolsKind.name });
		return (await until(one.thing, (id) => id !== "", ctx)) as WebSearchToolsId;
	}, context);
}

describe("the web search tools thing", () => {
	it("seeds one in Pi with every switch on and the first values", async () => {
		const ann = await n.person("Ann");
		const thing = await seeded();
		await n.holding(ann, n.pi, thing, async (ref) => {
			assert.deepEqual(ref.disabled?.value, []);
			assert.equal(ref.provider?.value, "auto");
			assert.equal(ref.searxngUrl?.value, "");
			assert.equal(ref.maxInlineChars?.value, 30_000);
			assert.deepEqual(ref.keyed?.value, []);
		});
	});

	it("switches one tool off and back on, keeping the others and kind order", async () => {
		const ann = await n.person("Ann");
		const thing = await seeded();
		await n.holding(ann, n.pi, thing, async (ref, ctx) => {
			assert.deepEqual(await ref.switchTool!({ tool: "fetch", on: false }, ctx), ["fetch"]);
			assert.deepEqual(ref.disabled?.value, ["fetch"]);
			assert.deepEqual(await ref.switchTool!({ tool: "search", on: false }, ctx), ["search", "fetch"]);
			assert.deepEqual(await ref.switchTool!({ tool: "fetch", on: true }, ctx), ["search"]);
			assert.deepEqual(await ref.switchTool!({ tool: "manage", on: false }, ctx), ["search", "manage"]);
			assert.deepEqual(await ref.switchTool!({ tool: "search", on: true }, ctx), ["manage"]);
		});
	});

	it("changes only the settings given and normalizes a SearXNG URL", async () => {
		const ann = await n.person("Ann");
		const thing = await seeded();
		await n.holding(ann, n.pi, thing, async (ref, ctx) => {
			const first = await ref.configure!({ provider: "duckduckgo", maxInlineChars: 10_000 }, ctx);
			assert.deepEqual(first, { provider: "duckduckgo", searxngUrl: "", maxInlineChars: 10_000 });
			const second = await ref.configure!({ searxngUrl: "https://search.example.com/searxng/" }, ctx);
			assert.deepEqual(second, {
				provider: "duckduckgo",
				searxngUrl: "https://search.example.com/searxng",
				maxInlineChars: 10_000,
			});
			assert.equal(ref.provider?.value, "duckduckgo");
			assert.equal(ref.searxngUrl?.value, "https://search.example.com/searxng");
			// Blank turns SearXNG off again.
			const third = await ref.configure!({ searxngUrl: "   " }, ctx);
			assert.equal(third.searxngUrl, "");
		});
	});

	it("refuses a SearXNG URL that is not an http(s) address, writing nothing", async () => {
		const ann = await n.person("Ann");
		const thing = await seeded();
		await n.holding(ann, n.pi, thing, async (ref, ctx) => {
			await assert.rejects(
				ref.configure!({ searxngUrl: "ftp://search.example.com" }, ctx),
				/is not an http\(s\) URL/,
			);
			await assert.rejects(ref.configure!({ searxngUrl: "not a url" }, ctx), /is not an http\(s\) URL/);
			assert.equal(ref.searxngUrl?.value, "");
		});
	});

	it("gives a Viewer the settings to read and no setter methods", async () => {
		const bob = await n.person("Bob");
		const thing = await seeded();
		await n.role(n.pi, thing, { kind: "person", person: bob.person }, "viewer");
		await n.holding(bob, n.pi, thing, async (ref) => {
			assert.deepEqual(ref.disabled?.value, []);
			assert.equal(ref.provider?.value, "auto");
			assert.equal(ref.switchTool, undefined);
			assert.equal(ref.configure, undefined);
			assert.equal(ref.setKey, undefined);
		});
	});

	it("starts a made thing in a place from its input (Override here), keeping the switches and values given", async () => {
		const ann = await n.person("Ann");
		const session = ids.session("s1");
		const place = await n.workspace(session);
		const thing = await n.thingIn(place, "Web Search", {
			disabled: ["content"],
			provider: "brave",
			maxInlineChars: 60_000,
		});
		await n.role(place, thing, { kind: "person", person: ann.person }, "editor");
		await n.holding(ann, place, thing, async (ref) => {
			assert.deepEqual(ref.disabled?.value, ["content"]);
			assert.equal(ref.provider?.value, "brave");
			assert.equal(ref.maxInlineChars?.value, 60_000);
			assert.equal(ref.searxngUrl?.value, "");
		});
	});
});
