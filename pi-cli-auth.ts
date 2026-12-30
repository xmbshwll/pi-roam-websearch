// Using the Pi coding agent CLI's sign-ins (~/.pi/agent/auth.json) for search in the standalone MCP server, outside
// Pi Roam sessions. It asks the `pi` CLI for an OAuth bearer token (`pi auth print-bearer-token`), so refreshes use
// the CLI's own locked credential store and rotated tokens stay in one place. Tokens are never cached, logged or
// included in errors; they only become the request's Authorization header.

import { execFile } from "node:child_process";
import { isRecord } from "./provider-kit.ts";
import {
	isPiSearchProviderType,
	PI_SEARCH_PROVIDER_LABELS,
	PI_SEARCH_PROVIDER_TYPES,
	type PiSearchCredential,
	type PiSearchProviderType,
} from "./provider-pi.ts";

const CLI_TIMEOUT_MS = 20_000;
const AVAILABILITY_TTL_MS = 15_000;
const MAX_CLI_OUTPUT = 64 * 1024;

type CliResult = { ok: true; stdout: string } | { ok: false; missing: boolean; detail: string };

function cliPath(): string {
	return process.env.PI_ROAM_MCP_PI_BIN?.trim() || "pi";
}

/** Runs the Pi CLI without a shell and captures its output, mapping failures to a safe description. */
function runPiCli(args: readonly string[]): Promise<CliResult> {
	return new Promise((resolve) => {
		execFile(
			cliPath(),
			args,
			{ timeout: CLI_TIMEOUT_MS, encoding: "utf-8", maxBuffer: MAX_CLI_OUTPUT, windowsHide: true },
			(error, stdout, stderr) => {
				if (error === null) {
					resolve({ ok: true, stdout: typeof stdout === "string" ? stdout : String(stdout ?? "") });
					return;
				}
				const code = (error as { code?: unknown }).code;
				const detail = String(stderr ?? "")
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 240);
				resolve({
					ok: false,
					missing: code === "ENOENT",
					detail: detail || (error.message ?? "the Pi CLI failed"),
				});
			},
		);
	});
}

function signInHint(providerType: PiSearchProviderType): string {
	return `sign in with \`pi auth login ${providerType}\` (or select the provider in Pi Roam Settings → Models inside a session)`;
}

function cliFailure(providerType: PiSearchProviderType, result: Extract<CliResult, { ok: false }>): string {
	const label = PI_SEARCH_PROVIDER_LABELS[providerType];
	if (result.missing) {
		return `the Pi ${label} sign-in needs the Pi CLI: install it on PATH or set PI_ROAM_MCP_PI_BIN, then ${signInHint(providerType)}`;
	}
	return `the Pi ${label} sign-in could not give a bearer token: ${result.detail}; ${signInHint(providerType)}`;
}

let cachedAvailability: { at: number; providers: PiSearchProviderType[] } | undefined;

/** Clears the short-lived sign-in availability cache (tests, or after a person signs in). */
export function clearPiCliAuthCache(): void {
	cachedAvailability = undefined;
}

async function checkPiCliProvider(providerType: PiSearchProviderType): Promise<boolean> {
	const result = await runPiCli(["auth", "check", "--provider", providerType, "--json", "--no-refresh"]);
	if (!result.ok) return false;
	try {
		const parsed = JSON.parse(result.stdout) as unknown;
		return (
			isRecord(parsed) &&
			parsed.provider === providerType &&
			parsed.status === "ready" &&
			parsed.authType === "oauth"
		);
	} catch {
		return false;
	}
}

/** The Pi sign-in provider types the Pi CLI can give a bearer token for, cached briefly. */
export async function discoverPiCliProviders(): Promise<PiSearchProviderType[]> {
	if (cachedAvailability !== undefined && Date.now() - cachedAvailability.at < AVAILABILITY_TTL_MS) {
		return [...cachedAvailability.providers];
	}
	const checks = await Promise.all(
		PI_SEARCH_PROVIDER_TYPES.map(async (providerType) => ({
			providerType,
			ready: await checkPiCliProvider(providerType),
		})),
	);
	const providers = checks.filter((check) => check.ready).map((check) => check.providerType);
	cachedAvailability = { at: Date.now(), providers };
	return [...providers];
}

/**
 * One request's Pi sign-in credential for `providerType`, through `pi auth print-bearer-token` (which refreshes an
 * expired OAuth token through the CLI). Throws with a clear sign-in message when the CLI cannot provide one.
 */
export async function authorizePiCliProvider(providerType: PiSearchProviderType): Promise<PiSearchCredential> {
	if (!isPiSearchProviderType(providerType)) {
		throw new Error(`Unknown Pi sign-in provider "${String(providerType)}"`);
	}
	const result = await runPiCli(["auth", "print-bearer-token", "--provider", providerType]);
	if (!result.ok) throw new Error(cliFailure(providerType, result));
	const bearer = result.stdout.trim();
	if (bearer === "" || /[\r\n]/.test(bearer)) {
		throw new Error(`the Pi ${PI_SEARCH_PROVIDER_LABELS[providerType]} sign-in returned an unusable bearer token`);
	}
	return { apiKey: bearer };
}
