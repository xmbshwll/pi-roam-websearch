// GitHub URLs read as what they are, through GitHub's REST API: a repository lists its metadata, README and file tree;
// a /blob/ URL returns the file; a /tree/ URL lists a folder; an issue or pull request returns the post with its
// comments. A token from Settings (or GITHUB_TOKEN / GH_TOKEN / a signed-in `gh` CLI) raises the API rate limit and
// reaches private repositories. Adapted from pi-web-access's `github-extract.ts` and `github-issue-pr.ts` (MIT,
// (c) Nico Bailon) to Pi Roam's page-reading tool.

import { execFileSync } from "node:child_process";
import { netFetch } from "./net.ts";
import { errorMessage, withTimeout } from "./provider-kit.ts";

/** What a GitHub fetch takes: an API token (optional) and an abort signal. */
export type GitHubOptions = { token?: string; signal?: AbortSignal };

/** A GitHub fetch's answer: title and Markdown content, or why it failed. */
export type GitHubResult = { title: string; content: string; error?: string };

const API = "https://api.github.com";
const TIMEOUT_MS = 30_000;
const MAX_TREE_ENTRIES = 500;
const MAX_README_CHARS = 80_000;

type Parsed =
	| { kind: "repo"; owner: string; repo: string }
	| { kind: "blob"; owner: string; repo: string; ref: string; path: string }
	| { kind: "tree"; owner: string; repo: string; ref: string; path: string }
	| { kind: "issue"; owner: string; repo: string; number: number; pull: boolean };

/** Parses a github.com URL into the thing it names, else null (not GitHub, or nothing we read). */
export function parseGitHubUrl(rawUrl: string): Parsed | null {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		return null;
	}
	if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;
	const parts = url.pathname
		.split("/")
		.filter(Boolean)
		.map((part) => decodeURIComponent(part));
	if (parts.length < 2) return null;
	const owner = parts[0]!;
	const repo = parts[1]!.replace(/\.git$/i, "");
	if (owner === "" || repo === "") return null;
	if (parts.length >= 4 && (parts[2] === "issues" || parts[2] === "pull" || parts[2] === "pulls")) {
		const number = Number.parseInt(parts[3]!, 10);
		if (Number.isInteger(number) && number > 0) {
			return { kind: "issue", owner, repo, number, pull: parts[2] !== "issues" };
		}
	}
	if (parts.length >= 5 && parts[2] === "blob") {
		return { kind: "blob", owner, repo, ref: parts[3]!, path: parts.slice(4).join("/") };
	}
	if (parts.length >= 4 && parts[2] === "tree") {
		return { kind: "tree", owner, repo, ref: parts[3]!, path: parts.slice(4).join("/") };
	}
	return { kind: "repo", owner, repo };
}

/** The token to call GitHub with: Settings first, then the environment, then a signed-in `gh` CLI. */
export function githubToken(configured?: string): string | undefined {
	if (configured !== undefined && configured.trim() !== "") return configured.trim();
	const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
	if (fromEnv !== undefined && fromEnv.trim() !== "") return fromEnv.trim();
	try {
		const token = execFileSync("gh", ["auth", "token"], {
			timeout: 2_000,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (token !== "") return token;
	} catch {
		// No gh CLI, or not signed in: anonymous API access still works for public repositories.
	}
	return undefined;
}

type ApiAnswer = { status: number; text: string };

async function githubApi(
	path: string,
	options: { token?: string; accept?: string; signal?: AbortSignal; url?: string },
): Promise<ApiAnswer> {
	const response = await netFetch(options.url ?? `${API}${path}`, {
		headers: {
			Accept: options.accept ?? "application/vnd.github+json",
			"User-Agent": "pi-roam-web-search",
			"X-GitHub-Api-Version": "2022-11-28",
			...(options.token === undefined ? {} : { Authorization: `Bearer ${options.token}` }),
		},
		signal: withTimeout(TIMEOUT_MS, options.signal),
	});
	const text = await response.text();
	return { status: response.status, text };
}

function explain(status: number, text: string, what: string, hasToken: boolean): string {
	if (status === 404) {
		return `GitHub returned 404 for ${what}${hasToken ? "" : " (a private repository needs a GitHub token in Settings → Web Search)"}`;
	}
	if ((status === 403 || status === 429) && /rate limit/i.test(text)) {
		return `GitHub's API rate limit was reached${hasToken ? "" : " (add a GitHub token in Settings → Web Search to raise it)"}`;
	}
	return `GitHub API error ${status} for ${what}: ${text.replace(/\s+/g, " ").slice(0, 200)}`;
}

function parseJson(text: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(text) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

type TreeEntry = { path?: unknown; type?: unknown };

async function repoTree(
	owner: string,
	repo: string,
	ref: string,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
	const answer = await githubApi(`/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, {
		token,
		...(signal === undefined ? {} : { signal }),
	});
	if (answer.status !== 200)
		throw new Error(explain(answer.status, answer.text, `${owner}/${repo} tree`, token !== undefined));
	const json = parseJson(answer.text);
	const entries = json !== undefined && Array.isArray(json.tree) ? (json.tree as TreeEntry[]) : [];
	return { entries, truncated: json?.truncated === true };
}

async function readRepo(
	parsed: Extract<Parsed, { kind: "repo" }>,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<GitHubResult> {
	const { owner, repo } = parsed;
	const answer = await githubApi(`/repos/${owner}/${repo}`, { token, ...(signal === undefined ? {} : { signal }) });
	if (answer.status !== 200)
		return {
			title: "",
			content: "",
			error: explain(answer.status, answer.text, `${owner}/${repo}`, token !== undefined),
		};
	const meta = parseJson(answer.text) ?? {};
	const branch = typeof meta.default_branch === "string" ? meta.default_branch : "main";
	const readme = await githubApi(`/repos/${owner}/${repo}/readme`, {
		token,
		accept: "application/vnd.github.raw+json",
		...(signal === undefined ? {} : { signal }),
	});
	const readmeText = readme.status === 200 ? readme.text.trim() : "";
	let tree: { entries: TreeEntry[]; truncated: boolean } = { entries: [], truncated: false };
	let treeError = "";
	try {
		tree = await repoTree(owner, repo, branch, token, signal);
	} catch (err) {
		treeError = errorMessage(err);
	}
	const files = tree.entries
		.filter((entry) => entry.type === "blob" && typeof entry.path === "string")
		.map((entry) => String(entry.path));
	const lines: string[] = [`# ${owner}/${repo}`, ""];
	if (typeof meta.description === "string" && meta.description.trim() !== "") lines.push(meta.description.trim(), "");
	const facts: string[] = [];
	if (typeof meta.stargazers_count === "number") facts.push(`${meta.stargazers_count} stars`);
	if (typeof meta.forks_count === "number") facts.push(`${meta.forks_count} forks`);
	if (typeof meta.language === "string" && meta.language !== "") facts.push(meta.language);
	facts.push(`default branch ${branch}`);
	if (meta.archived === true) facts.push("archived");
	if (typeof meta.updated_at === "string") facts.push(`updated ${meta.updated_at.slice(0, 10)}`);
	lines.push(facts.join(" · "), "");
	if (licenseOf(meta.license) !== "") lines.push(`License: ${licenseOf(meta.license)}`, "");
	if (readmeText !== "") {
		const readmeCut =
			readmeText.length > MAX_README_CHARS
				? `${readmeText.slice(0, MAX_README_CHARS)}\n\n[README cut at ${MAX_README_CHARS.toLocaleString("en-US")} characters]`
				: readmeText;
		lines.push("## README", "", readmeCut, "");
	}
	if (files.length > 0) {
		const shown = files.slice(0, MAX_TREE_ENTRIES);
		lines.push(
			`## Files (${shown.length}${files.length > shown.length ? ` of ${files.length}` : ""}${tree.truncated ? ", tree truncated by GitHub" : ""})`,
			"",
			...shown.map((file) => `- ${file}`),
		);
	} else if (treeError !== "") {
		lines.push(`(The file tree could not be read: ${treeError})`);
	}
	return { title: `${owner}/${repo}`, content: lines.join("\n") };
}

function licenseOf(license: unknown): string {
	if (typeof license !== "object" || license === null) return "";
	const record = license as Record<string, unknown>;
	return typeof record.spdx_id === "string" ? record.spdx_id : typeof record.name === "string" ? record.name : "";
}

async function readBlob(
	parsed: Extract<Parsed, { kind: "blob" }>,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<GitHubResult> {
	const { owner, repo, ref, path } = parsed;
	const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
	const answer = await githubApi("", {
		token,
		accept: "application/vnd.github.raw+json",
		url: rawUrl,
		...(signal === undefined ? {} : { signal }),
	});
	if (answer.status !== 200)
		return {
			title: "",
			content: "",
			error: explain(answer.status, answer.text, `${owner}/${repo}/${path}`, token !== undefined),
		};
	return { title: `${path} (${owner}/${repo}@${ref})`, content: answer.text };
}

async function readTree(
	parsed: Extract<Parsed, { kind: "tree" }>,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<GitHubResult> {
	const { owner, repo, ref, path } = parsed;
	const prefix = path === "" ? "" : `${path.replace(/\/+$/, "")}/`;
	const tree = await repoTree(owner, repo, ref, token, signal);
	const under = tree.entries.filter(
		(entry) =>
			typeof entry.path === "string" &&
			entry.path.startsWith(prefix) &&
			entry.path.slice(prefix.length).includes("/") === false,
	);
	const lines = [`# ${owner}/${repo}/${prefix}${path === "" ? "" : ""} (${ref})`, ""];
	if (under.length === 0) lines.push("(No entries were listed at this path.)");
	for (const entry of under.slice(0, MAX_TREE_ENTRIES)) {
		lines.push(`- ${entry.path}${entry.type === "tree" ? "/" : ""}`);
	}
	if (under.length > MAX_TREE_ENTRIES) lines.push("", `[${under.length - MAX_TREE_ENTRIES} more entries not shown]`);
	return { title: `${owner}/${repo}/${path}@${ref}`, content: lines.join("\n") };
}

function bodyText(value: unknown): string {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : "(empty)";
}

async function readIssue(
	parsed: Extract<Parsed, { kind: "issue" }>,
	token: string | undefined,
	signal?: AbortSignal,
): Promise<GitHubResult> {
	const { owner, repo, number, pull } = parsed;
	const answer = await githubApi(`/repos/${owner}/${repo}/issues/${number}`, {
		token,
		...(signal === undefined ? {} : { signal }),
	});
	if (answer.status !== 200)
		return {
			title: "",
			content: "",
			error: explain(answer.status, answer.text, `${owner}/${repo}#${number}`, token !== undefined),
		};
	const issue = parseJson(answer.text) ?? {};
	const isPull = pull || issue.pull_request !== undefined;
	const title = typeof issue.title === "string" ? issue.title : `#${number}`;
	const state = typeof issue.state === "string" ? issue.state : "unknown";
	const user =
		typeof issue.user === "object" &&
		issue.user !== null &&
		typeof (issue.user as Record<string, unknown>).login === "string"
			? String((issue.user as Record<string, unknown>).login)
			: "unknown";
	const lines = [
		`# ${owner}/${repo}${isPull ? " pull request" : " issue"} #${number}: ${title}`,
		"",
		`State: ${state}${issue.merged_at === null || issue.merged_at === undefined ? "" : " (merged)"} · Author: ${user} · Created: ${String(issue.created_at ?? "?").slice(0, 10)} · Updated: ${String(issue.updated_at ?? "?").slice(0, 10)}`,
	];
	if (Array.isArray(issue.labels) && issue.labels.length > 0) {
		const labels = issue.labels
			.map((label) =>
				typeof label === "object" && label !== null && typeof (label as Record<string, unknown>).name === "string"
					? String((label as Record<string, unknown>).name)
					: "",
			)
			.filter(Boolean);
		if (labels.length > 0) lines.push(`Labels: ${labels.join(", ")}`);
	}
	if (typeof issue.html_url === "string") lines.push(issue.html_url);
	lines.push("", "## Description", "", bodyText(issue.body));
	const comments = await githubApi(`/repos/${owner}/${repo}/issues/${number}/comments?per_page=30&page=1`, {
		token,
		...(signal === undefined ? {} : { signal }),
	});
	if (comments.status === 200) {
		try {
			const list = JSON.parse(comments.text) as unknown;
			if (Array.isArray(list) && list.length > 0) {
				lines.push("", `## Comments (${list.length}${list.length === 30 ? ", first 30" : ""})`);
				for (const comment of list) {
					if (typeof comment !== "object" || comment === null) continue;
					const record = comment as Record<string, unknown>;
					const author =
						typeof record.user === "object" &&
						record.user !== null &&
						typeof (record.user as Record<string, unknown>).login === "string"
							? String((record.user as Record<string, unknown>).login)
							: "unknown";
					lines.push(
						"",
						`### ${author} (${String(record.created_at ?? "?").slice(0, 10)})`,
						"",
						bodyText(record.body),
					);
				}
			}
		} catch {
			// Comments are best effort.
		}
	}
	return { title: `${owner}/${repo}#${number}: ${title}`, content: lines.join("\n") };
}

/** Reads a GitHub URL (repo, file, folder, issue or pull request); null when `url` is not a GitHub URL we read. */
export async function fetchGitHub(url: string, options: GitHubOptions = {}): Promise<GitHubResult | null> {
	const parsed = parseGitHubUrl(url);
	if (parsed === null) return null;
	const token = githubToken(options.token);
	try {
		switch (parsed.kind) {
			case "repo":
				return await readRepo(parsed, token, options.signal);
			case "blob":
				return await readBlob(parsed, token, options.signal);
			case "tree":
				return await readTree(parsed, token, options.signal);
			case "issue":
				return await readIssue(parsed, token, options.signal);
		}
	} catch (err) {
		if (options.signal?.aborted) throw err;
		return { title: "", content: "", error: errorMessage(err) };
	}
}
