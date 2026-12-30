// A copy of the plugin's own files, without its node_modules, in a fresh temporary folder: a test server refuses a
// plugin folder that has Pi Roam's own package under node_modules (the tests' dev dependency). Only the runtime
// dependencies the plugin's package.json names are copied beside it, as an install would have them, so the test build
// bundles the same code as the published plugin.

import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

/** The installed runtime dependency closure (`npm ls --omit=dev --all --parseable`), relative to the repository. */
export const RUNTIME_PACKAGES = [
	"node_modules/@mozilla/readability",
	"node_modules/linkedom",
	"node_modules/turndown",
	"node_modules/@mixmark-io/domino",
	"node_modules/boolbase",
	"node_modules/css-select",
	"node_modules/css-what",
	"node_modules/cssomnom",
	"node_modules/domelementtype",
	"node_modules/domhandler",
	"node_modules/dom-serializer",
	"node_modules/domutils",
	"node_modules/entities",
	"node_modules/html-escaper",
	"node_modules/htmlparser2",
	"node_modules/htmlparser2/node_modules/domelementtype",
	"node_modules/htmlparser2/node_modules/domhandler",
	"node_modules/htmlparser2/node_modules/domutils",
	"node_modules/htmlparser2/node_modules/entities",
	"node_modules/htmlparser2/node_modules/dom-serializer",
	"node_modules/htmlparser2/node_modules/dom-serializer/node_modules/entities",
	"node_modules/nth-check",
	"node_modules/uhyphen",
	"node_modules/pdf-parse",
	"node_modules/pdf-parse/node_modules/debug",
	"node_modules/node-ensure",
	"node_modules/ms",
];

/** Copies the plugin (facets, manifest, package.json and runtime dependencies) into a new temporary folder. */
export async function copyPlugin(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "pi-roam-web-search-plugin-"));
	for (const name of await readdir(ROOT)) {
		if (/\.(ts|tsx)$/.test(name) || ["plugin.json", "package.json", "README.md", "CHANGELOG.md"].includes(name)) {
			await cp(join(ROOT, name), join(dir, name));
		}
	}
	for (const relative of RUNTIME_PACKAGES) {
		await mkdir(dirname(join(dir, relative)), { recursive: true });
		await cp(join(ROOT, relative), join(dir, relative), { recursive: true });
	}
	return dir;
}

/** Removes a copy `copyPlugin` made. */
export async function removePlugin(dir: string): Promise<void> {
	await rm(dir, { recursive: true, force: true });
}
