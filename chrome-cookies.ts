// Reading Google cookies for Gemini Web from a Chromium-based browser's cookie database (Chrome, Chromium, Brave, Arc,
// Helium on macOS; Chrome, Chromium, Brave on Linux; Chrome, Chromium, Brave, Edge on Windows). The database is copied
// to a temporary folder and read with node:sqlite. On macOS and Linux encrypted values (v10, AES-128-CBC with a key
// derived from the browser's "Safe Storage" password) are decrypted with the macOS Keychain (via `security`) or Linux
// Secret Service (via `secret-tool`). On Windows v10 values use AES-256-GCM with the DPAPI-protected key in Local
// State (unprotected as the current user through PowerShell), and Chrome 127+'s app-bound v20 values are read by a
// headless copy of the browser itself: a temporary profile gets Local State and the cookie database, the installed
// browser decrypts them with its own app-bound key, and the cookies come back over its DevTools protocol. Browsers
// keep running and nothing in their stores is changed. Adapted from pi-web-access's `chrome-cookies.ts` (MIT, (c) Nico
// Bailon).

import { execFileSync, spawn } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** A cookie header map: cookie name to value. */
export type CookieMap = Record<string, string>;

/** The result of reading Gemini cookies from a browser. */
export type CookieRead =
	| { ok: true; cookies: CookieMap; browser: string; profile: string }
	| { ok: false; error: string };

type BrowserConfig = {
	id: string;
	name: string;
	baseDir: string;
	usesLocalAppData?: boolean;
	keychainService?: string;
	keychainAccount?: string;
	secretToolApp?: string;
};

const MACOS_BROWSERS: BrowserConfig[] = [
	{
		id: "chrome",
		name: "Chrome",
		baseDir: "Library/Application Support/Google/Chrome",
		keychainService: "Chrome Safe Storage",
		keychainAccount: "Chrome",
	},
	{
		id: "brave",
		name: "Brave",
		baseDir: "Library/Application Support/BraveSoftware/Brave-Browser",
		keychainService: "Brave Safe Storage",
		keychainAccount: "Brave",
	},
	{
		id: "arc",
		name: "Arc",
		baseDir: "Library/Application Support/Arc/User Data",
		keychainService: "Arc Safe Storage",
		keychainAccount: "Arc",
	},
	{
		id: "chromium",
		name: "Chromium",
		baseDir: "Library/Application Support/Chromium",
		keychainService: "Chromium Safe Storage",
		keychainAccount: "Chromium",
	},
	{
		id: "helium",
		name: "Helium",
		baseDir: "Library/Application Support/net.imput.helium",
		keychainService: "Helium Safe Storage",
		keychainAccount: "Helium",
	},
];

const LINUX_BROWSERS: BrowserConfig[] = [
	{ id: "chrome", name: "Chrome", baseDir: ".config/google-chrome", secretToolApp: "chrome" },
	{ id: "chromium", name: "Chromium", baseDir: ".config/chromium", secretToolApp: "chromium" },
	{ id: "brave", name: "Brave", baseDir: ".config/BraveSoftware/Brave-Browser", secretToolApp: "brave" },
];

const WINDOWS_BROWSERS: BrowserConfig[] = [
	{ id: "chrome", name: "Chrome", baseDir: "Google/Chrome/User Data", usesLocalAppData: true },
	{ id: "chromium", name: "Chromium", baseDir: "Chromium/User Data", usesLocalAppData: true },
	{ id: "brave", name: "Brave", baseDir: "BraveSoftware/Brave-Browser/User Data", usesLocalAppData: true },
	{ id: "edge", name: "Edge", baseDir: "Microsoft/Edge/User Data", usesLocalAppData: true },
];

/** Cookie names Gemini uses, most important first. */
const COOKIE_NAMES = new Set([
	"__Secure-1PSID",
	"__Secure-1PSIDTS",
	"__Secure-1PSIDCC",
	"__Secure-1PAPISID",
	"NID",
	"AEC",
	"SOCS",
	"__Secure-BUCKET",
	"__Secure-ENID",
	"SID",
	"HSID",
	"SSID",
	"APISID",
	"SAPISID",
	"__Secure-3PSID",
	"__Secure-3PSIDTS",
	"__Secure-3PAPISID",
	"SIDCC",
]);
const REQUIRED_COOKIES = ["__Secure-1PSID", "__Secure-1PSIDTS"];

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function defaultProfileFirst(a: string, b: string): number {
	if (a === "Default" && b !== "Default") return -1;
	if (b === "Default" && a !== "Default") return 1;
	return a.localeCompare(b);
}

/** Runs a helper command quietly and returns its trimmed stdout, or `null` when it fails or prints nothing. */
function runQuiet(command: string, args: readonly string[], timeout: number): string | null {
	try {
		const output = execFileSync(command, args, {
			timeout,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return output === "" ? null : output;
	} catch {
		return null;
	}
}

function browsers(): BrowserConfig[] {
	if (process.platform === "darwin") return MACOS_BROWSERS;
	if (process.platform === "linux") return LINUX_BROWSERS;
	if (process.platform === "win32") return WINDOWS_BROWSERS;
	return [];
}

/** Browser ids a cookie preference may name. */
export const BROWSER_IDS: readonly string[] = ["chrome", "chromium", "brave", "arc", "helium", "edge"];

type Preference = { browser?: string; profile?: string };

/** Parses the `browserCookies` setting: "", "on", "<browser>", or "<browser>:<profile>". */
export function parseBrowserCookiesPreference(value: string): Preference | null {
	const trimmed = value.trim();
	if (trimmed === "") return null;
	if (trimmed === "on") return {};
	const [browser, ...rest] = trimmed.split(":");
	const id = (browser ?? "").trim().toLowerCase();
	if (!BROWSER_IDS.includes(id)) return null;
	const profile = rest.join(":").trim();
	if (profile !== "" && (!/^[A-Za-z0-9 _.()-]{1,60}$/.test(profile) || profile.includes(".."))) return null;
	return { browser: id, ...(profile === "" ? {} : { profile }) };
}

/** Whether a `browserCookies` setting value is blank or a valid preference. */
export function validBrowserCookiesSetting(value: string): boolean {
	return value.trim() === "" || parseBrowserCookiesPreference(value) !== null;
}

function listProfiles(basePath: string): string[] {
	try {
		return readdirSync(basePath)
			.filter((name) => {
				const full = join(basePath, name);
				try {
					if (!statSync(full).isDirectory()) return false;
				} catch {
					return false;
				}
				return existsSync(join(full, "Cookies")) || existsSync(join(full, "Network", "Cookies"));
			})
			.sort(defaultProfileFirst);
	} catch {
		return [];
	}
}

function cookieDatabasePath(profilePath: string): string | undefined {
	for (const candidate of [join(profilePath, "Cookies"), join(profilePath, "Network", "Cookies")]) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function basePathOf(config: BrowserConfig, home: string): string {
	if (config.usesLocalAppData && process.platform === "win32") {
		const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
		return join(local, config.baseDir);
	}
	return join(home, config.baseDir);
}

function readPassword(config: BrowserConfig): string | null {
	if (process.platform === "darwin") {
		if (config.keychainService === undefined || config.keychainAccount === undefined) return null;
		return runQuiet(
			"security",
			["find-generic-password", "-w", "-s", config.keychainService, "-a", config.keychainAccount],
			15_000,
		);
	}
	if (process.platform === "linux") {
		if (config.secretToolApp !== undefined) {
			const output = runQuiet("secret-tool", ["lookup", "application", config.secretToolApp], 10_000);
			if (output !== null) return output;
		}
		return "peanuts";
	}
	return null;
}

/** Decrypts one Chromium v10 cookie value with `key`; strips the 32-byte host hash on schema version ≥ 24. */
export function decryptCookieValue(encrypted: Uint8Array, key: Buffer, stripHostHash: boolean): string | null {
	const buffer = Buffer.from(encrypted);
	if (buffer.length < 3 || buffer.subarray(0, 3).toString("utf8") !== "v10") return null;
	const ciphertext = buffer.subarray(3);
	if (ciphertext.length === 0) return "";
	try {
		const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
		decipher.setAutoPadding(false);
		let plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
		const padding = plain[plain.length - 1] ?? 0;
		if (padding > 0 && padding <= 16) plain = plain.subarray(0, plain.length - padding);
		const bytes = stripHostHash && plain.length >= 32 ? plain.subarray(32) : plain;
		const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		// Chrome 130 prefixes the value with a 32-byte SHA-256 domain hash when the schema version is 24 or later.
		let start = 0;
		while (start < decoded.length && decoded.charCodeAt(start) < 0x20) start++;
		return decoded.slice(start);
	} catch {
		return null;
	}
}

/** Decrypts a Windows Chromium v10 cookie value: AES-256-GCM, `v10` + 12-byte nonce + ciphertext + 16-byte tag. */
export function decryptWindowsCookieValue(encrypted: Uint8Array, key: Buffer, stripHostHash: boolean): string | null {
	const buffer = Buffer.from(encrypted);
	if (buffer.length < 3 + 12 + 16 || buffer.subarray(0, 3).toString("utf8") !== "v10") return null;
	try {
		const nonce = buffer.subarray(3, 15);
		const ciphertext = buffer.subarray(15, buffer.length - 16);
		const tag = buffer.subarray(buffer.length - 16);
		const decipher = createDecipheriv("aes-256-gcm", key, nonce);
		decipher.setAuthTag(tag);
		const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
		const bytes = stripHostHash && plain.length >= 32 ? plain.subarray(32) : plain;
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
}

const windowsKeyCache = new Map<string, Buffer | null>();

/** Unprotects DPAPI data for the current Windows user through PowerShell; `null` when it fails. */
function unprotectWindowsData(protectedData: Buffer): Buffer | null {
	const script =
		"Add-Type -AssemblyName System.Security;$data=[Convert]::FromBase64String($env:PI_ROAM_COOKIE_DATA);$clear=[System.Security.Cryptography.ProtectedData]::Unprotect($data,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Write([Convert]::ToBase64String($clear))";
	const encoded = Buffer.from(script, "utf16le").toString("base64");
	try {
		const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
			timeout: 10_000,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
			env: { ...process.env, PI_ROAM_COOKIE_DATA: protectedData.toString("base64") },
			windowsHide: true,
		}).trim();
		if (output === "") return null;
		const clear = Buffer.from(output, "base64");
		return clear.length > 0 ? clear : null;
	} catch {
		return null;
	}
}

function readWindowsV10Key(basePath: string): Buffer | null {
	if (windowsKeyCache.has(basePath)) return windowsKeyCache.get(basePath) ?? null;
	let key: Buffer | null = null;
	try {
		const state = JSON.parse(readFileSync(join(basePath, "Local State"), "utf8")) as {
			os_crypt?: { encrypted_key?: unknown };
		};
		const raw =
			typeof state.os_crypt?.encrypted_key === "string"
				? Buffer.from(state.os_crypt.encrypted_key, "base64")
				: undefined;
		if (raw !== undefined && raw.subarray(0, 5).toString("utf8") === "DPAPI") {
			const clear = unprotectWindowsData(raw.subarray(5));
			if (clear?.length === 32) key = clear;
		}
	} catch {
		// No Local State or an unreadable one: there is no v10 key.
	}
	windowsKeyCache.set(basePath, key);
	return key;
}

type WindowsRoot = "LOCALAPPDATA" | "ProgramFiles" | "ProgramFilesX86";

/** Each Windows browser's executable paths, by environment root, in the order tried. */
const WINDOWS_EXECUTABLES: Readonly<
	Record<string, readonly (readonly [root: WindowsRoot, parts: readonly string[]])[]>
> = {
	chrome: [
		["LOCALAPPDATA", ["Google", "Chrome", "Application", "chrome.exe"]],
		["ProgramFiles", ["Google", "Chrome", "Application", "chrome.exe"]],
		["ProgramFilesX86", ["Google", "Chrome", "Application", "chrome.exe"]],
	],
	chromium: [
		["LOCALAPPDATA", ["Chromium", "Application", "chrome.exe"]],
		["ProgramFiles", ["Chromium", "Application", "chrome.exe"]],
	],
	brave: [
		["LOCALAPPDATA", ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]],
		["ProgramFiles", ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"]],
	],
	edge: [
		["LOCALAPPDATA", ["Microsoft", "Edge", "Application", "msedge.exe"]],
		["ProgramFiles", ["Microsoft", "Edge", "Application", "msedge.exe"]],
		["ProgramFilesX86", ["Microsoft", "Edge", "Application", "msedge.exe"]],
	],
};

/** The installed executable for a Windows browser, from the usual install folders (or `null`). */
export function windowsBrowserExecutable(configId: string, env: NodeJS.ProcessEnv = process.env): string | null {
	const roots: Record<WindowsRoot, string> = {
		LOCALAPPDATA: env.LOCALAPPDATA ?? "",
		ProgramFiles: env.ProgramFiles ?? env.PROGRAMFILES ?? "",
		ProgramFilesX86: env["ProgramFiles(x86)"] ?? env["PROGRAMFILES(X86)"] ?? "",
	};
	for (const [rootKey, parts] of WINDOWS_EXECUTABLES[configId] ?? []) {
		const root = roots[rootKey];
		if (root === "") continue;
		const candidate = join(root, ...parts);
		if (existsSync(candidate)) return candidate;
	}
	return null;
}

/** Reads the DevTools websocket endpoint from a Chromium browser's stderr. */
export function parseDevToolsEndpoint(text: string): string | null {
	const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(text);
	return match?.[1] ?? null;
}

/** Picks Gemini's cookies out of DevTools `Storage.getCookies` cookies (only google.com hosts, known names). */
export function geminiCookiesFromDevTools(raw: unknown): CookieMap {
	const cookies: CookieMap = {};
	if (!Array.isArray(raw)) return cookies;
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const cookie = item as { name?: unknown; value?: unknown; domain?: unknown };
		if (typeof cookie.name !== "string" || typeof cookie.value !== "string" || cookie.value === "") continue;
		if (!COOKIE_NAMES.has(cookie.name)) continue;
		const domain = typeof cookie.domain === "string" ? cookie.domain.toLowerCase() : "";
		const host = domain.startsWith(".") ? domain.slice(1) : domain;
		if (host !== "google.com" && !host.endsWith(".google.com")) continue;
		if (cookies[cookie.name] === undefined) cookies[cookie.name] = cookie.value;
	}
	return cookies;
}

type CdpCookieResult = { ok: true; cookies: CookieMap } | { ok: false; error: string };

/** Reads cookies from a running browser's DevTools browser endpoint (`Storage.getCookies`). */
function readCookiesOverDevTools(endpoint: string, timeoutMs: number): Promise<CdpCookieResult> {
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result: CdpCookieResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				ws.close();
			} catch {
				// Already closed.
			}
			resolve(result);
		};
		const ws = new WebSocket(endpoint);
		const timer = setTimeout(
			() => finish({ ok: false, error: "the browser did not answer the cookie request in time" }),
			timeoutMs,
		);
		ws.addEventListener("open", () => {
			ws.send(JSON.stringify({ id: 1, method: "Storage.getCookies", params: {} }));
		});
		ws.addEventListener("message", (event) => {
			let message: { id?: unknown; error?: { message?: unknown }; result?: { cookies?: unknown } };
			try {
				message = JSON.parse(String(event.data)) as typeof message;
			} catch {
				return;
			}
			if (message.id !== 1) return;
			if (message.error !== undefined) {
				const detail = typeof message.error.message === "string" ? message.error.message : "the request failed";
				finish({ ok: false, error: `browser DevTools error: ${detail}` });
				return;
			}
			finish({ ok: true, cookies: geminiCookiesFromDevTools(message.result?.cookies) });
		});
		ws.addEventListener("error", () =>
			finish({ ok: false, error: "could not connect to the browser's DevTools endpoint" }),
		);
		ws.addEventListener("close", () =>
			finish({ ok: false, error: "the browser closed before answering the cookie request" }),
		);
	});
}

/** Waits for a spawned browser to print its DevTools websocket endpoint on stdout or stderr. */
function waitForDevToolsEndpoint(child: ReturnType<typeof spawn>, name: string): Promise<string> {
	return new Promise((resolve, reject) => {
		let output = "";
		const timer = setTimeout(() => {
			reject(new Error(`${name} did not start a DevTools endpoint in time`));
		}, 20_000);
		const onData = (chunk: Buffer): void => {
			output = `${output}${chunk.toString("utf-8")}`.slice(-8_000);
			const found = parseDevToolsEndpoint(output);
			if (found !== null) {
				clearTimeout(timer);
				resolve(found);
			}
		};
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(new Error(`${name} could not start: ${err.message}`));
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`${name} exited (${code ?? "unknown"}) before opening DevTools`));
		});
	});
}

/** Runs a headless copy of the browser on a temporary profile and reads its Google cookies over DevTools. */
async function readCookiesThroughBrowser(
	config: BrowserConfig,
	basePath: string,
	profilePath: string,
	profile: string,
): Promise<CookieRead> {
	const executable = windowsBrowserExecutable(config.id, process.env);
	if (executable === null) {
		return { ok: false, error: `${config.name}'s executable was not found in its usual install folders` };
	}
	const localState = join(basePath, "Local State");
	const dbPath = cookieDatabasePath(profilePath);
	if (!existsSync(localState) || dbPath === undefined) {
		return { ok: false, error: `${config.name}'s Local State or cookie database is missing` };
	}
	const dir = mkdtempSync(join(tmpdir(), "pi-roam-web-search-browser-"));
	const profileName = basename(profilePath);
	let child: ReturnType<typeof spawn> | undefined;
	try {
		copyFileSync(localState, join(dir, "Local State"));
		const targetDb = join(dir, profileName, relative(profilePath, dbPath));
		mkdirSync(dirname(targetDb), { recursive: true });
		copyFileSync(dbPath, targetDb);
		if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${targetDb}-wal`);
		const args = [
			"--headless",
			"--remote-debugging-port=0",
			`--user-data-dir=${dir}`,
			`--profile-directory=${profileName}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-gpu",
			"--disable-extensions",
			"--disable-background-networking",
			"--disable-component-update",
			"--disable-sync",
			"--remote-allow-origins=*",
			"about:blank",
		];
		const spawned = spawn(executable, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		child = spawned;
		const endpoint = await waitForDevToolsEndpoint(spawned, config.name);
		const read = await readCookiesOverDevTools(endpoint, 15_000);
		if (!read.ok) return { ok: false, error: read.error };
		const cookies = read.cookies;
		if (REQUIRED_COOKIES.every((name) => cookies[name] !== undefined)) {
			return { ok: true, cookies, browser: config.name, profile };
		}
		return {
			ok: false,
			error: `${config.name} (${profile}) did not give all of ${REQUIRED_COOKIES.join(", ")} through its browser session`,
		};
	} catch (err) {
		return {
			ok: false,
			error: `${config.name} browser fallback failed: ${errorText(err)}`,
		};
	} finally {
		if (child?.pid !== undefined) {
			try {
				execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
					stdio: "ignore",
					timeout: 10_000,
					windowsHide: true,
				});
			} catch {
				try {
					child.kill();
				} catch {
					// Already gone.
				}
			}
		}
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// A lingering browser process may hold a file; the temporary folder is harmless.
		}
	}
}

type CookieRow = { name?: unknown; value?: unknown; encrypted_value?: unknown; path?: unknown };

type RowsRead = { version: number; rows: CookieRow[] };

/** Copies a cookie database to a temporary folder, reads its schema version and Google rows, and cleans up. */
function readCookieRows(dbPath: string): RowsRead {
	const dir = mkdtempSync(join(tmpdir(), "pi-roam-web-search-cookies-"));
	try {
		const dbCopy = join(dir, "Cookies");
		copyFileSync(dbPath, dbCopy);
		if (existsSync(`${dbPath}-wal`)) copyFileSync(`${dbPath}-wal`, `${dbCopy}-wal`);
		const db = new DatabaseSync(dbCopy, { readOnly: true });
		try {
			let version = 0;
			try {
				const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
					| { value?: unknown }
					| undefined;
				version = Number(meta?.value ?? 0);
			} catch {
				// A browser without a meta table: treat as an older schema.
			}
			const rows = db
				.prepare("SELECT name, value, encrypted_value, path FROM cookies WHERE host_key LIKE ? OR host_key LIKE ?")
				.all("%google.com", "%.google.com") as CookieRow[];
			return { version, rows };
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const NO_COOKIE_DATABASE = "No Chromium-based browser profile with a cookie database was found";

function hasRequiredCookies(cookies: CookieMap): boolean {
	return REQUIRED_COOKIES.every((name) => cookies[name] !== undefined);
}

/** Why a profile's cookies cannot be used: none found, or some of the required ones are missing. */
function cookieProblem(config: BrowserConfig, profile: string, cookies: CookieMap): string {
	return REQUIRED_COOKIES.some((name) => cookies[name] !== undefined)
		? `${config.name} (${profile}) has some Gemini cookies but not all of ${REQUIRED_COOKIES.join(", ")}`
		: `${config.name} (${profile}) has no Gemini cookies — sign in at gemini.google.com in it`;
}

/** Decrypts the Google cookie rows of one profile's cookie database. */
function decryptCookieRows(
	read: RowsRead,
	basePath: string,
	win: boolean,
	initialKey: Buffer | null,
): { cookies: CookieMap; sawAppBound: boolean; keyProblem: boolean } {
	const cookies: CookieMap = {};
	let key = initialKey;
	let sawAppBound = false;
	let keyProblem = false;
	for (const row of read.rows) {
		const name = typeof row.name === "string" ? row.name : "";
		if (name === "" || !COOKIE_NAMES.has(name)) continue;
		let value = typeof row.value === "string" && row.value !== "" ? row.value : undefined;
		if (value === undefined && row.encrypted_value instanceof Uint8Array && row.encrypted_value.length > 0) {
			const prefix = Buffer.from(row.encrypted_value.subarray(0, 3)).toString("utf8");
			if (win) {
				if (prefix === "v20") {
					sawAppBound = true;
					continue;
				}
				if (prefix === "v10") {
					key ??= readWindowsV10Key(basePath);
					if (key === null) {
						keyProblem = true;
						continue;
					}
					value = decryptWindowsCookieValue(row.encrypted_value, key, read.version >= 24) ?? undefined;
				}
			} else if (key !== null) {
				value = decryptCookieValue(row.encrypted_value, key, read.version >= 24) ?? undefined;
			}
		}
		if (value === undefined || value === "") continue;
		if (cookies[name] === undefined) cookies[name] = value;
	}
	return { cookies, sawAppBound, keyProblem };
}

/**
 * Reads Gemini's cookies from a Chromium-family browser: `preference` is the `browserCookies` setting ("" reads none,
 * "on" scans every installed browser in order, "<browser>[:<profile>]" picks one).
 */
export async function getGeminiWebCookies(preference: string): Promise<CookieRead> {
	const parsed = parseBrowserCookiesPreference(preference);
	if (parsed === null) {
		return {
			ok: false,
			error:
				preference.trim() === ""
					? "Browser cookies are off (set Browser cookies in Settings → Web Search to on, chrome, brave, …)"
					: `Invalid Browser cookies setting "${preference}"`,
		};
	}
	const configs = browsers();
	if (configs.length === 0) {
		return { ok: false, error: `Reading browser cookies is not supported on ${process.platform}` };
	}
	const chosen = parsed.browser === undefined ? configs : configs.filter((config) => config.id === parsed.browser);
	if (chosen.length === 0) {
		return { ok: false, error: `Browser "${parsed.browser}" is not available on ${process.platform}` };
	}
	const win = process.platform === "win32";
	const home = homedir();
	let sawDatabase = false;
	let lastProblem = NO_COOKIE_DATABASE;
	for (const config of chosen) {
		const basePath = basePathOf(config, home);
		const profiles = parsed.profile !== undefined ? [parsed.profile] : listProfiles(basePath);
		for (const profile of profiles) {
			const profilePath = join(basePath, profile);
			const dbPath = cookieDatabasePath(profilePath);
			if (dbPath === undefined) continue;
			sawDatabase = true;
			let read: RowsRead;
			try {
				read = readCookieRows(dbPath);
			} catch (err) {
				lastProblem = `Could not read ${config.name}'s cookie database: ${errorText(err)}`;
				continue;
			}
			let key: Buffer | null = null;
			if (!win) {
				const password = readPassword(config);
				if (password === null) {
					lastProblem = `Could not read ${config.name}'s cookie encryption password (the Keychain may have refused access)`;
					continue;
				}
				key = pbkdf2Sync(password, "saltysalt", process.platform === "darwin" ? 1003 : 1, 16, "sha1");
			}
			const { cookies, sawAppBound, keyProblem } = decryptCookieRows(read, basePath, win, key);
			if (hasRequiredCookies(cookies)) {
				return { ok: true, cookies, browser: config.name, profile };
			}
			if (win && sawAppBound) {
				// Chrome 127+'s app-bound (v20) cookies cannot be decrypted outside the browser: let a headless copy of
				// the installed browser decrypt them with its own key and hand them back over DevTools.
				const throughBrowser = await readCookiesThroughBrowser(config, basePath, profilePath, profile);
				if (throughBrowser.ok) return throughBrowser;
				lastProblem = throughBrowser.error;
				continue;
			}
			if (win && keyProblem && Object.keys(cookies).length === 0) {
				lastProblem = `Could not read ${config.name}'s Windows cookie encryption key (DPAPI refused or Local State has no key)`;
			} else {
				lastProblem = cookieProblem(config, profile, cookies);
			}
		}
	}
	return { ok: false, error: sawDatabase ? lastProblem : NO_COOKIE_DATABASE };
}
