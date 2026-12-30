// Google Application Default Credentials for the Gemini API when no Gemini API key is saved: reads the ADC file named
// by GOOGLE_APPLICATION_CREDENTIALS, else ~/.config/gcloud/application_default_credentials.json, mints an OAuth access
// token (authorized_user refresh-token grant or service_account JWT-bearer grant) and caches it until shortly before
// it expires. Adapted from pi-web-access's `gemini-adc.ts` (MIT, (c) Nico Bailon), without the GCE metadata server path.

import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";
const CACHE_SKEW_MS = 60_000;

type Adc = Record<string, unknown>;

let cached: { token: string; expiresAt: number } | undefined;

/** The path of the ADC file in use, or undefined when there is none. */
export function adcPath(): string | undefined {
	const fromEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
	if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
	const standard = join(homedir(), ".config", "gcloud", "application_default_credentials.json");
	return existsSync(standard) ? standard : undefined;
}

/** Whether an ADC file is present (so Gemini API calls may authenticate without an API key). */
export function hasAdcCredentials(): boolean {
	return adcPath() !== undefined;
}

function readAdc(): Adc | undefined {
	const path = adcPath();
	if (path === undefined) return undefined;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Adc) : undefined;
	} catch {
		return undefined;
	}
}

async function postToken(params: URLSearchParams): Promise<{ token: string; expiresIn: number }> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: params.toString(),
		signal: AbortSignal.timeout(30_000),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`Google token endpoint error ${response.status}: ${body.slice(0, 200)}`);
	}
	const data = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
	if (typeof data.access_token !== "string" || data.access_token === "") {
		throw new Error("Google token endpoint returned no access token");
	}
	return {
		token: data.access_token,
		expiresIn: typeof data.expires_in === "number" && Number.isFinite(data.expires_in) ? data.expires_in : 3_600,
	};
}

function base64url(value: string | Uint8Array): string {
	return Buffer.from(value).toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function serviceAccountAssertion(adc: Adc, tokenUri: string): string {
	const email = adc.client_email;
	const key = adc.private_key;
	if (typeof email !== "string" || typeof key !== "string") {
		throw new Error("The ADC service account file needs client_email and private_key");
	}
	const now = Math.floor(Date.now() / 1000);
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = base64url(
		JSON.stringify({
			iss: email,
			scope: SCOPE,
			aud: tokenUri,
			iat: now,
			exp: now + 3_600,
		}),
	);
	const unsigned = `${header}.${payload}`;
	const signer = createSign("RSA-SHA256");
	signer.update(unsigned);
	signer.end();
	return `${unsigned}.${base64url(signer.sign(key))}`;
}

/**
 * Mints (or returns the cached) OAuth access token from the ADC file, or undefined when there is no ADC file.
 * Throws when the file exists but its grant fails (refused refresh token, unreadable key).
 */
export async function adcAccessToken(): Promise<string | undefined> {
	const adc = readAdc();
	if (adc === undefined) return undefined;
	if (cached !== undefined && cached.expiresAt - CACHE_SKEW_MS > Date.now()) return cached.token;
	const type = adc.type;
	let grant: { token: string; expiresIn: number };
	if (type === "authorized_user") {
		const clientId = adc.client_id;
		const clientSecret = adc.client_secret;
		const refreshToken = adc.refresh_token;
		if (typeof clientId !== "string" || typeof clientSecret !== "string" || typeof refreshToken !== "string") {
			throw new Error("The ADC authorized_user file needs client_id, client_secret and refresh_token");
		}
		grant = await postToken(
			new URLSearchParams({
				grant_type: "refresh_token",
				client_id: clientId,
				client_secret: clientSecret,
				refresh_token: refreshToken,
			}),
		);
	} else if (type === "service_account") {
		const tokenUri = typeof adc.token_uri === "string" && adc.token_uri !== "" ? adc.token_uri : TOKEN_URL;
		grant = await postToken(
			new URLSearchParams({
				grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
				assertion: serviceAccountAssertion(adc, tokenUri),
			}),
		);
	} else {
		throw new Error(`Unsupported ADC credential type: ${String(type ?? "none")}`);
	}
	cached = { token: grant.token, expiresAt: Date.now() + grant.expiresIn * 1_000 };
	return grant.token;
}

/** Clears the cached token (tests). */
export function clearAdcCache(): void {
	cached = undefined;
}
