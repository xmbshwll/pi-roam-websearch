// The source check's building blocks: source quality hints, passage extraction at exact offsets with hashes, artifact
// assembly (deduplicated, capped at 20 sources, missing-evidence vs unclear) and the model-readable summary.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assessClaim,
	buildPassages,
	buildResearchArtifact,
	classifySource,
	extractRelevantSpans,
	formatSourceCheck,
	hashContent,
	withClaimAssessment,
	withReviewedArtifact,
} from "../source-check.ts";

describe("classifySource", () => {
	it("reads the kind of source from its URL", () => {
		assert.equal(classifySource("https://github.com/acme/tool/issues/3"), "repo_issue");
		assert.equal(classifySource("https://docs.example.com/guide"), "official_docs");
		assert.equal(classifySource("https://example.com/docs/api"), "official_docs");
		assert.equal(classifySource("https://example.com/documentation/api"), "vendor_docs");
		assert.equal(classifySource("https://reuters.com/news/item"), "news");
		assert.equal(classifySource("https://stackoverflow.com/questions/1"), "forum");
		assert.equal(classifySource("https://someone.substack.com/p/post"), "blog");
		assert.equal(classifySource("https://random.example/page"), "unknown");
		assert.equal(classifySource("not a url"), "unknown");
	});
});

describe("hashContent", () => {
	it("hashes as sha256:<hex>", () => {
		assert.match(hashContent("abc"), /^sha256:[0-9a-f]{64}$/);
		assert.equal(hashContent("abc"), hashContent("abc"));
		assert.notEqual(hashContent("abc"), hashContent("abd"));
	});
});

describe("extractRelevantSpans", () => {
	it("picks the sentences sharing the most words with the claim, with exact offsets into the page", () => {
		const content =
			"The weather is nice today. The streaming API supports TLS on every endpoint. Unrelated text follows here. TLS support was added in 2024.";
		const spans = extractRelevantSpans(content, "The API supports streaming over TLS", "");
		assert.equal(spans.length, 2);
		for (const span of spans) {
			assert.equal(content.slice(span.start, span.end), span.text);
			assert.match(span.text, /TLS/);
		}
		assert.match(spans[0]!.text, /streaming API supports TLS|TLS support was added/);
	});

	it("keeps short acronyms as whole words in the same case and skips sentences with no shared words", () => {
		const content = "An API is here. A rapid test runs. Caching matters for latency.";
		const spans = extractRelevantSpans(content, "API", "");
		assert.deepEqual(
			spans.map((span) => span.text),
			["An API is here."],
		);
	});
});

describe("buildPassages and assessClaim", () => {
	it("includes each snippet and up to three relevant sentences of its fetched page", () => {
		const content = "One. Pi Roam plugins run code. Nothing else. Pi Roam agents work in sessions. More filler.";
		const passages = buildPassages(
			[{ rank: 1, url: "https://pi.dev", title: "Pi", snippet: "snippet text", quality: "official_docs" }],
			[{ url: "https://pi.dev", content }],
			"Pi Roam plugins",
		);
		assert.equal(passages[0]!.passage_id, "p-1-0");
		assert.equal(passages[0]!.text, "snippet text");
		const extracted = passages.filter((passage) => passage.extraction_span !== undefined);
		assert.equal(extracted.length >= 1, true);
		for (const passage of extracted) {
			assert.equal(content.slice(passage.extraction_span!.start, passage.extraction_span!.end), passage.text);
			assert.equal(passage.content_hash, hashContent(passage.text));
		}
	});

	it("assesses missing-evidence with no passages and unclear with passages", () => {
		assert.equal(assessClaim("claim", []).status, "missing-evidence");
		assert.equal(
			assessClaim("claim", [{ passage_id: "p-1-0", source_url: "u", source_rank: 1, text: "t" }]).status,
			"unclear",
		);
	});
});

describe("buildResearchArtifact", () => {
	const results = Array.from({ length: 24 }, (_, index) => ({
		title: `Source ${index}`,
		url: `https://example.com/${index}`,
		snippet: index === 0 ? "Pi Roam is an agentic operating system." : `Filler ${index}.`,
	}));

	it("deduplicates by URL, caps at 20 sources, hashes and assesses the claim", () => {
		const artifact = withClaimAssessment(
			buildResearchArtifact({
				query: "Pi Roam agentic",
				provider: "duckduckgo",
				results: [...results, { ...results[0]! }],
				fetched: [
					{
						url: "https://example.com/0",
						title: "Source 0",
						content: "Intro. Pi Roam is an agentic operating system for agents. End.",
					},
				],
				recency: "week",
				domainFilter: ["example.com", "-ads.example"],
			}),
			["Pi Roam agentic"],
		);
		assert.match(artifact.id, /^research-[0-9a-f]+$/);
		assert.equal(artifact.type, "research");
		assert.equal(artifact.query, "Pi Roam agentic");
		assert.equal(artifact.sources.length, 20);
		assert.equal(new Set(artifact.sources.map((source) => source.url)).size, 20);
		assert.equal(artifact.sources[0]!.rank, 1);
		assert.equal(artifact.sources[0]!.fetched, true);
		assert.match(artifact.sources[0]!.content_hash ?? "", /^sha256:/);
		assert.deepEqual(artifact.filters, {
			recency: "week",
			domain_include: ["example.com"],
			domain_exclude: ["ads.example"],
		});
		assert.equal(artifact.claims?.[0]?.status, "unclear");
		assert.equal(
			artifact.passages.some((passage) => passage.extraction_span !== undefined),
			true,
		);
	});

	it("records search errors in the artifact", () => {
		const artifact = buildResearchArtifact({
			query: "x",
			results: [],
			errors: [{ query: "x", error: "Every provider failed" }],
		});
		assert.deepEqual(artifact.errors, [{ query: "x", error: "Every provider failed" }]);
		assert.equal(artifact.claims, undefined);
	});
});

describe("withReviewedArtifact", () => {
	it("keeps only selected sources and their passages, renumbers ranks and applies the reviewed rationale", () => {
		const artifact = withClaimAssessment(
			buildResearchArtifact({
				query: "Pi Roam agentic",
				provider: "duckduckgo",
				results: [
					{ title: "Keep", url: "https://keep.example", snippet: "Pi Roam is agentic." },
					{ title: "Drop", url: "https://drop.example", snippet: "Pi Roam is another thing." },
				],
				fetched: [{ url: "https://keep.example", title: "Keep", content: "Pi Roam is agentic." }],
			}),
			["Pi Roam agentic"],
		);
		const reviewed = withReviewedArtifact(artifact, {
			summary: "Person-reviewed rationale.",
			selectedUrls: ["https://keep.example"],
		});
		assert.equal(reviewed.sources.length, 1);
		assert.equal(reviewed.sources[0]!.url, "https://keep.example");
		assert.equal(reviewed.sources[0]!.rank, 1);
		assert.equal(
			reviewed.passages.every((passage) => passage.source_url === "https://keep.example"),
			true,
		);
		assert.equal(
			reviewed.passages.every((passage) => passage.source_rank === 1),
			true,
		);
		assert.equal(reviewed.claims?.[0]?.rationale, "Person-reviewed rationale.");
		assert.equal(reviewed.summary, "Person-reviewed rationale.");
	});
});

describe("formatSourceCheck", () => {
	it("summarises status, rationale, sources and passages, and names the responseId and content tool", () => {
		const artifact = withClaimAssessment(
			buildResearchArtifact({
				query: "Pi Roam is an agentic OS",
				provider: "duckduckgo",
				results: [
					{ title: "Pi Roam", url: "https://pi.dev/roam", snippet: "Pi Roam is an agentic operating system." },
				],
				errors: [{ query: "other", error: "boom" }],
			}),
			["Pi Roam is an agentic OS"],
		);
		const text = formatSourceCheck(artifact, {
			responseId: "r123",
			contentTool: "xmbshwll__web_search__tools__content",
		});
		assert.match(text, /^# Source check: Pi Roam is an agentic OS/);
		assert.match(text, /\*\*Status:\*\* unclear \(confidence 0\.30\)/);
		assert.match(text, /Sources: 1 · Passages: 1/);
		assert.match(text, /1\. \[unknown\] Pi Roam/);
		assert.match(text, /- p-1-0: Pi Roam is an agentic operating system\./);
		assert.match(text, /## Errors\n- other: boom/);
		assert.match(text, /responseId "r123".*xmbshwll__web_search__tools__content/);
	});
});
