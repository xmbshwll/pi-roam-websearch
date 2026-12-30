// Runs the browser tests (`test/*.test.tsx`) the way a plugin with dependencies has to: the page test runner loads the
// plugin repository as the server under test, and a folder with Pi Roam's own package under `node_modules` is refused
// there ("a test server refuses a plugin folder that has Pi Roam's own plugins under `node_modules`"). So the plugin's
// own files and its runtime dependencies are copied into `test-page-tmp/` (inside the repository, so imports of
// `@earendil-works/pi-roam` still resolve to the dev dependency), the tests run there against that copy, and the copy is
// removed afterwards.

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { RUNTIME_PACKAGES } from "../test/temp-plugin.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TMP = join(ROOT, "test-page-tmp");

function cleanup(): void {
	rmSync(TMP, { recursive: true, force: true });
}

cleanup();
process.on("exit", cleanup);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		cleanup();
		process.exit(1);
	});
}

mkdirSync(join(TMP, "test"), { recursive: true });
for (const name of readdirSync(ROOT)) {
	const path = join(ROOT, name);
	if (!statSync(path).isFile()) continue;
	if (/\.(ts|tsx)$/.test(name) || ["plugin.json", "package.json", "README.md", "CHANGELOG.md"].includes(name)) {
		cpSync(path, join(TMP, name));
	}
}
for (const name of readdirSync(join(ROOT, "test"))) {
	if (name.endsWith(".test.tsx")) cpSync(join(ROOT, "test", name), join(TMP, "test", name));
}
for (const relativePath of RUNTIME_PACKAGES) {
	const from = join(ROOT, relativePath);
	if (!existsSync(from)) throw new Error(`missing runtime dependency ${relativePath}: run npm install first`);
	const to = join(TMP, relativePath);
	mkdirSync(dirname(to), { recursive: true });
	cpSync(from, to, { recursive: true });
}

const tests = readdirSync(join(TMP, "test"))
	.filter((name) => name.endsWith(".test.tsx"))
	.map((name) => relative(ROOT, join(TMP, "test", name)));
if (tests.length === 0) {
	console.log("no page tests (test/*.test.tsx)");
	process.exit(0);
}

const result = spawnSync(
	process.execPath,
	[
		"--disable-warning=ExperimentalWarning",
		"--import",
		"@earendil-works/pi-roam/v1/testing/register",
		"--test",
		"--test-timeout=120000",
		"--test-force-exit",
		...tests,
	],
	{ cwd: ROOT, stdio: "inherit" },
);
cleanup();
process.exit(result.status ?? 1);
