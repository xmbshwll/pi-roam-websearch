// Source check: gathers evidence for a claim and returns a machine-readable research artifact. Search results are
// deduplicated and capped at 20 sources; up to five pages are fetched; passages are the search snippets plus the
// sentences of fetched pages that share the most words with the claim, with exact offsets and SHA-256 hashes. The
// artifact never judges the claim: retrieved passages make it "unclear" for manual review, none make it
// "missing-evidence". Ported from pi-web-access's `source-check.ts` (MIT, (c) Nico Bailon).

import { createHash, randomBytes } from "node:crypto";
import type { RecencyFilter, SearchResult } from "./provider-kit.ts";

/** What kind of page a source is, from its URL. */
export type SourceQuality = "official_docs" | "vendor_docs" | "repo_issue" | "blog" | "forum" | "news" | "unknown";
/** How the evidence stands for the claim: never judged automatically, so `unclear` or `missing-evidence`. */
export type ClaimStatus = "supported" | "contradicted" | "unclear" | "missing-evidence";

/** One source of the evidence: its rank, URL, title, snippet and what reading the page found. */
export type ResearchSource = {
	rank: number;
	url: string;
	title: string;
	snippet?: string;
	fetch_timestamp?: number;
	content_hash?: string;
	quality: SourceQuality;
	fetched?: boolean;
	fetch_error?: string;
};

/** One passage of evidence: a snippet or a sentence of a fetched page, with its place in the page. */
export type ResearchPassage = {
	passage_id: string;
	source_url: string;
	source_rank: number;
	text: string;
	extraction_span?: { start: number; end: number };
	content_hash?: string;
};

/** The assessment of the claim: status, the passages that bear on it (for a person to weigh) and why. */
export type ClaimAssessment = {
	claim: string;
	status: ClaimStatus;
	supporting_passages: string[];
	contradicting_passages: string[];
	rationale: string;
	confidence: number;
};

/** The research artifact: the query/claim, sources, passages, claim assessments and filters. */
export type ResearchArtifact = {
	id: string;
	type: "research";
	timestamp: number;
	query: string;
	sources: ResearchSource[];
	passages: ResearchPassage[];
	claims?: ClaimAssessment[];
	provider?: string;
	summary?: string;
	content_hash?: string;
	filters?: { recency?: RecencyFilter; domain_include: string[]; domain_exclude: string[] };
	errors?: Array<{ query: string; error: string }>;
};

/** What `buildResearchArtifact` takes: the results gathered and the pages read for them. */
export type BuildArtifactInput = {
	query: string;
	provider?: string;
	results: Array<SearchResult & { rank?: number }>;
	fetched?: Array<{ url: string; title: string; content: string; error?: string }>;
	recency?: RecencyFilter;
	domainFilter?: string[];
	errors?: Array<{ query: string; error: string }>;
};

const OFFICIAL_DOCS_HOSTS = /^(developers\.|docs\.|learn\.|reference\.)|\.github\.io$/i;
const OFFICIAL_DOCS_PATHS = /\/(docs?|reference)(\/|\b)/i;
const VENDOR_DOCS_PATHS = /\/(documentation|docs?)\//i;
const REPO_ISSUE_PATHS = /\/(issues|pull|pulls)\//i;
const BLOG_HOSTS = /(medium\.com|substack\.com|dev\.to|hashnode\.)/i;
const BLOG_PATHS = /\/blogs?\//i;
const FORUM_HOSTS = /(stackoverflow\.com|serverfault\.com|superuser\.com|discourse\.|community\.)/i;
const FORUM_PATHS = /\/(forum|forums|threads)\//i;
const NEWS_HOSTS =
	/(reuters\.com|bloomberg\.com|techcrunch\.com|theverge\.com|arstechnica\.com|wired\.com|cnet\.com|zdnet\.com)/i;
const NEWS_PATHS = /\/news(\/|$)/i;

/** Classifies a source URL into a rough quality hint. */
export function classifySource(url: string): SourceQuality {
	let host = "";
	let path = "";
	try {
		const parsed = new URL(url);
		host = parsed.hostname;
		path = parsed.pathname;
	} catch {
		return "unknown";
	}
	if (REPO_ISSUE_PATHS.test(path)) return "repo_issue";
	if (OFFICIAL_DOCS_HOSTS.test(host) || OFFICIAL_DOCS_PATHS.test(path)) return "official_docs";
	if (VENDOR_DOCS_PATHS.test(path)) return "vendor_docs";
	if (NEWS_HOSTS.test(host) || NEWS_PATHS.test(path)) return "news";
	if (FORUM_HOSTS.test(host) || FORUM_PATHS.test(path)) return "forum";
	if (BLOG_HOSTS.test(host) || BLOG_PATHS.test(path)) return "blog";
	return "unknown";
}

/** One search answer's part in a source check: the results it found and its error, when any. */
type EvidenceAnswer = {
	readonly query: string;
	readonly error?: string;
	readonly results: readonly { readonly title: string; readonly url: string; readonly snippet: string }[];
};

/**
 * Collects the deduplicated evidence sources of a source check (at most 20, ranked in order) and every query error.
 */
export function collectEvidenceSources(answers: readonly EvidenceAnswer[]): {
	results: Array<{ title: string; url: string; snippet: string; rank: number }>;
	errors: Array<{ query: string; error: string }>;
} {
	const results: Array<{ title: string; url: string; snippet: string; rank: number }> = [];
	const errors: Array<{ query: string; error: string }> = [];
	const seen = new Set<string>();
	for (const answer of answers) {
		if (answer.error !== undefined) errors.push({ query: answer.query, error: answer.error });
		for (const result of answer.results) {
			if (seen.has(result.url)) continue;
			if (results.length >= 20) break;
			seen.add(result.url);
			results.push({ ...result, rank: results.length + 1 });
		}
	}
	return { results, errors };
}

/** The SHA-256 of a text, as `sha256:<hex>`. */
export function hashContent(text: string): string {
	return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

function tokenize(value: string): string[] {
	// Short words are mostly noise ("the", "for"), but short acronyms and numbers ("API", "TLS", "429") carry meaning.
	return [
		...new Set(
			value
				.split(/[^A-Za-z0-9]+/)
				.filter((term) => term.length > 3 || (term.length > 1 && /^[A-Z0-9]+$/.test(term)))
				.map((term) => (term.length > 3 ? term.toLowerCase() : term)),
		),
	];
}

/** Long terms match inside words in any case; short acronyms only as whole words in the same case. */
function countMatches(terms: string[], text: string): number {
	const lower = text.toLowerCase();
	const words = new Set(text.split(/[^A-Za-z0-9]+/));
	return terms.filter((term) => (term.length > 3 ? lower.includes(term) : words.has(term))).length;
}

type Span = { text: string; start: number; end: number };

/** The sentences of `content` that share the most words with `claim` and `snippet`, at most three. */
export function extractRelevantSpans(content: string, claim: string, snippet: string): Span[] {
	const sentences: Span[] = [];
	// A sentence ends at punctuation (plus closing quotes, brackets, emphasis or a [n] citation) followed by whitespace or
	// the end, so "example.com" stays inside its sentence. The lookbehind starts each attempt only at the beginning of a
	// punctuation run, which keeps the scan linear on long runs such as "!!!…x".
	const boundary = /(?<![.!?])[.!?]+(?:["'”’)\]*_]|\[\d+\])*(?=\s|$)/g;
	let segmentStart = 0;
	const addSentence = (end: number) => {
		const raw = content.slice(segmentStart, end);
		const text = raw.trim();
		if (text.length > 0 && text.length <= 400) {
			const start = segmentStart + raw.indexOf(text);
			sentences.push({ text, start, end: start + text.length });
		}
		segmentStart = end;
	};
	for (const match of content.matchAll(boundary)) addSentence((match.index ?? 0) + match[0].length);
	addSentence(content.length);
	const claimTerms = tokenize(claim);
	const snippetTerms = tokenize(snippet);
	return sentences
		.map((sentence, index) => ({
			sentence,
			index,
			claim: countMatches(claimTerms, sentence.text),
			snippet: countMatches(snippetTerms, sentence.text),
		}))
		.filter((item) => item.claim + item.snippet > 0)
		.sort((a, b) => b.claim - a.claim || b.snippet - a.snippet || a.index - b.index)
		.slice(0, 3)
		.map(({ sentence }) => sentence);
}

/** The passages of `sources`: each snippet, then up to three relevant sentences of its fetched page. */
export function buildPassages(
	sources: ResearchSource[],
	fetched: Array<{ url: string; content: string; error?: string }> = [],
	claim = "",
): ResearchPassage[] {
	const passages: ResearchPassage[] = [];
	const fetchedByUrl = new Map(fetched.map((item) => [item.url, item]));
	for (const source of sources) {
		if (source.snippet !== undefined && source.snippet !== "") {
			passages.push({
				passage_id: `p-${source.rank}-0`,
				source_url: source.url,
				source_rank: source.rank,
				text: source.snippet,
				content_hash: hashContent(source.snippet),
			});
		}
		const page = fetchedByUrl.get(source.url);
		if (page !== undefined && page.error === undefined && page.content !== "") {
			for (const [index, span] of extractRelevantSpans(page.content, claim, source.snippet ?? "").entries()) {
				passages.push({
					passage_id: `p-${source.rank}-${index + 1}`,
					source_url: source.url,
					source_rank: source.rank,
					text: span.text,
					extraction_span: { start: span.start, end: span.end },
					content_hash: hashContent(span.text),
				});
			}
		}
	}
	return passages;
}

/** Assesses the claim from the passages: no passages is `missing-evidence`, any passage is `unclear` for review. */
export function assessClaim(claim: string, passages: ResearchPassage[]): ClaimAssessment {
	if (passages.length === 0) {
		return {
			claim,
			status: "missing-evidence",
			supporting_passages: [],
			contradicting_passages: [],
			rationale: "No passages were retrieved for the claim.",
			confidence: 0.2,
		};
	}
	return {
		claim,
		status: "unclear",
		supporting_passages: [],
		contradicting_passages: [],
		rationale:
			"Passages were retrieved, but automated semantic support or contradiction assessment is unavailable; review the cited passages manually.",
		confidence: 0.3,
	};
}

/** Builds the research artifact from the search results and the pages read: deduplicated sources, passages, hashes. */
export function buildResearchArtifact(input: BuildArtifactInput): ResearchArtifact {
	const filters = input.domainFilter ?? [];
	const fetchedByUrl = new Map((input.fetched ?? []).map((page) => [page.url, page]));
	const sources: ResearchSource[] = [];
	const seen = new Set<string>();
	for (const [index, result] of input.results.entries()) {
		if (seen.has(result.url)) continue;
		seen.add(result.url);
		if (sources.length >= 20) break;
		const page = fetchedByUrl.get(result.url);
		const readablePage = page !== undefined && page.error === undefined ? page : undefined;
		sources.push({
			rank: result.rank ?? index + 1,
			url: result.url,
			title: result.title,
			...(result.snippet === "" ? {} : { snippet: result.snippet }),
			quality: classifySource(result.url),
			fetched: readablePage !== undefined,
			...(page === undefined ? {} : { fetch_timestamp: Date.now() }),
			...(readablePage === undefined ? {} : { content_hash: hashContent(readablePage.content) }),
			...(page?.error === undefined ? {} : { fetch_error: page.error }),
		});
	}
	const passages = buildPassages(sources, input.fetched, input.query);
	const domainInclude = filters.filter((domain) => !domain.startsWith("-"));
	const domainExclude = filters.filter((domain) => domain.startsWith("-")).map((domain) => domain.slice(1));
	return {
		id: `research-${randomBytes(6).toString("hex")}`,
		type: "research",
		timestamp: Date.now(),
		query: input.query,
		sources,
		passages,
		...(input.provider === undefined ? {} : { provider: input.provider }),
		...(passages.length > 0 ? { content_hash: hashContent(passages.map((passage) => passage.text).join("\n")) } : {}),
		filters: {
			...(input.recency === undefined ? {} : { recency: input.recency }),
			domain_include: domainInclude,
			domain_exclude: domainExclude,
		},
		...(input.errors === undefined || input.errors.length === 0 ? {} : { errors: input.errors }),
	};
}

/** Adds the claim assessments (one per claim) to the artifact. */
export function withClaimAssessment(artifact: ResearchArtifact, claims: string[]): ResearchArtifact {
	return { ...artifact, claims: claims.map((claim) => assessClaim(claim, artifact.passages)) };
}

/** Applies a person-reviewed assessment and selected sources to a research artifact. */
export function withReviewedArtifact(
	artifact: ResearchArtifact,
	review: { summary: string; selectedUrls: readonly string[] },
): ResearchArtifact {
	const selected = new Set(review.selectedUrls);
	const kept = artifact.sources.filter((source) => selected.has(source.url));
	const rankByUrl = new Map(kept.map((source, index) => [source.url, index + 1]));
	const sources = kept.map((source, index) => ({ ...source, rank: index + 1 }));
	const passages = artifact.passages.flatMap((passage) => {
		const source_rank = rankByUrl.get(passage.source_url);
		return source_rank === undefined ? [] : [{ ...passage, source_rank }];
	});
	const claims = artifact.claims?.map((claim) =>
		claim.claim === artifact.query ? { ...claim, rationale: review.summary } : claim,
	);
	return {
		...artifact,
		sources,
		passages,
		...(claims === undefined ? {} : { claims }),
		summary: review.summary,
	};
}

export function formatSourceCheck(
	artifact: ResearchArtifact,
	options: { responseId?: string; contentTool?: string } = {},
): string {
	const lines: string[] = [`# Source check: ${artifact.query}`, ""];
	const assessment = artifact.claims?.[0];
	if (assessment !== undefined) {
		lines.push(
			`**Status:** ${assessment.status} (confidence ${assessment.confidence.toFixed(2)})`,
			`**Rationale:** ${assessment.rationale}`,
			"",
		);
	}
	lines.push(`Sources: ${artifact.sources.length} · Passages: ${artifact.passages.length}`, "");
	if (artifact.sources.length > 0) {
		lines.push("## Sources");
		let budget = 4_000;
		let omitted = 0;
		const passagesByRank = new Map<number, ResearchPassage[]>();
		for (const passage of artifact.passages) {
			const group = passagesByRank.get(passage.source_rank);
			if (group === undefined) passagesByRank.set(passage.source_rank, [passage]);
			else group.push(passage);
		}
		for (const source of artifact.sources) {
			lines.push(
				`${source.rank}. [${source.quality}] ${source.title}${source.fetched ? "" : " (not fetched)"}\n   ${source.url}`,
			);
			for (const passage of passagesByRank.get(source.rank) ?? []) {
				const flat = passage.text.replace(/\s+/g, " ").trim();
				const text = flat.length > 400 ? `${flat.slice(0, 400).replace(/[\uD800-\uDBFF]$/, "")}…` : flat;
				if (text.length > budget) {
					omitted++;
				} else {
					budget -= text.length;
					const span = passage.extraction_span === undefined ? "" : ` @${passage.extraction_span.start}`;
					lines.push(`   - ${passage.passage_id}${span}: ${text}`);
				}
			}
		}
		if (omitted > 0) lines.push(`   (${omitted} more passage(s) in the stored artifact)`);
		lines.push("");
	}
	if (artifact.errors !== undefined && artifact.errors.length > 0) {
		lines.push("## Errors");
		for (const error of artifact.errors) lines.push(`- ${error.query}: ${error.error}`);
		lines.push("");
	}
	if (options.responseId !== undefined) {
		const via = options.contentTool === undefined ? "the content tool" : `\`${options.contentTool}\``;
		lines.push(
			`Full artifact stored as responseId "${options.responseId}" — read it with ${via}({ responseId: "${options.responseId}", offset: 0 }) (JSON; page with offset/limit or search with findText).`,
		);
	}
	return lines.join("\n");
}
