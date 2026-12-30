// The curator review pane (presentational, wired by its callbacks in a real page): a draft's queries and selectable
// sources, adding a search, editing the summary, regenerating, approving, cancelling and clearing a finished review.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { waitFor } from "@testing-library/dom";
import type { CuratorDraft } from "../contract.ts";
import { CuratorPanel } from "../curator.tsx";

function reviewDraft(overrides: Partial<CuratorDraft> = {}): CuratorDraft {
	return {
		id: "draft-1",
		createdAt: 1,
		expiresAt: 2,
		status: "review",
		queries: [
			{
				id: "q1",
				query: "pi roam",
				provider: "duckduckgo",
				answer: "Pi Roam is an agentic OS.",
				results: [
					{ title: "Source A", url: "https://a.example", snippet: "A snippet", selected: true },
					{ title: "Source B", url: "https://b.example", snippet: "B snippet", selected: true },
				],
				status: "done",
				by: "agent",
			},
		],
		summary: "Original summary.",
		summaryBy: "deterministic",
		summaryEdited: false,
		regenerateRequested: false,
		...overrides,
	};
}

describe("the curator review pane", () => {
	it("shows the review, toggles a source, adds a search, edits and approves the summary, regenerates and cancels", async () => {
		const page = await componentPage();
		const calls: string[] = [];
		page.render(
			<CuratorPanel
				draft={reviewDraft()}
				onAddSearch={(query, provider) => calls.push(`add:${query}:${provider}`)}
				onCancel={() => calls.push("cancel")}
				onRegenerate={() => calls.push("regenerate")}
				onSaveSummary={(text) => calls.push(`save:${text}`)}
				onSubmit={(summary) => calls.push(`submit:${summary}`)}
				onToggleResult={(queryId, index, selected) => calls.push(`toggle:${queryId}:${index}:${selected}`)}
			/>,
		);
		await page.screen.findByText("Waiting for your review");
		assert.ok(page.screen.getByText("pi roam"));
		assert.ok(page.screen.getByText("Pi Roam is an agentic OS."));
		assert.ok(page.screen.getByText("2 of 2 sources kept"));
		assert.equal(
			await page.screen.findByRole("link", { name: "Source A" }).then((a) => a.getAttribute("href")),
			"https://a.example",
		);

		await page.user.click(await page.screen.findByRole("checkbox", { name: "Source B" }));
		await waitFor(() => assert.deepEqual(calls, ["toggle:q1:1:false"]));

		const input = await page.screen.findByRole("textbox", { name: "Add another search query" });
		await page.user.type(input, "follow up");
		await page.user.click(await page.screen.findByRole("button", { name: "Add search" }));
		await waitFor(() => assert.ok(calls.includes("add:follow up:auto")));
		assert.equal((input as HTMLInputElement).value, "");

		const summary = await page.screen.findByRole("textbox", { name: "Summary" });
		await page.user.clear(summary);
		await page.user.type(summary, "Edited summary.");
		await page.user.click(await page.screen.findByRole("button", { name: "Regenerate summary" }));
		await page.user.click(await page.screen.findByRole("button", { name: "Approve and return to agent" }));
		await page.user.click(await page.screen.findByRole("button", { name: "Cancel review" }));
		await waitFor(() => {
			assert.ok(calls.includes("regenerate"));
			assert.ok(calls.includes("submit:Edited summary."));
			assert.ok(calls.includes("cancel"));
		});
	});

	it("shows a finished review and clears it", async () => {
		const page = await componentPage();
		let dismissed = false;
		page.render(
			<CuratorPanel
				draft={reviewDraft({ status: "submitted", summary: "Approved summary.", summaryEdited: true })}
				history={[
					{
						id: "past-1",
						createdAt: 1,
						finishedAt: 2,
						status: "cancelled",
						queries: reviewDraft().queries,
						summary: "A past review summary.",
						summaryEdited: false,
					},
				]}
				onDismiss={() => {
					dismissed = true;
				}}
			/>,
		);
		await page.screen.findByText("Reviewed summary returned to the agent.");
		assert.ok(page.screen.getByText("Approved summary."));
		assert.ok(page.screen.getByText("Past reviews"));
		assert.ok(page.screen.getByText("A past review summary."));
		assert.ok(page.screen.getByText("Cancelled"));
		await page.user.click(await page.screen.findByRole("button", { name: "Clear" }));
		await waitFor(() => assert.equal(dismissed, true));
	});
});
