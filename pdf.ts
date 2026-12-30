// PDF text extraction with the PDF.js build that ships inside `pdf-parse` (v1.10.100), imported directly: it is plain
// CommonJS without `import.meta`, dynamic import or a native canvas, so it bundles into a Pi Roam facet (the newer
// `unpdf`/PDF.js builds do not). Text is rebuilt page by page, keeping lines, and the document's title is read from
// the PDF metadata when it has one.

import PDFJS from "pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js";

/** Time one PDF extraction may take. */
export const PDF_TIMEOUT_MS = 30_000;
/** Pages read at most; the rest is cut with a notice. */
export const PDF_MAX_PAGES = 200;

/** A PDF's extracted text, page count and metadata title. */
export type PdfText = { text: string; pages: number; title?: string };

/** Rebuilds readable text from one page's text items: a new line whenever the baseline or the font size moves. */
function pageText(items: readonly { str?: string; transform?: number[]; hasEOL?: boolean }[]): string {
	let out = "";
	let lastY: number | undefined;
	let lastSize: number | undefined;
	for (const item of items) {
		const str = item.str ?? "";
		const transform = item.transform ?? [];
		const y = typeof transform[5] === "number" ? transform[5] : undefined;
		const size =
			typeof transform[0] === "number" && typeof transform[3] === "number"
				? Math.hypot(transform[0], transform[1] ?? 0) || Math.abs(transform[3])
				: undefined;
		if (lastY !== undefined && y !== undefined) {
			const movedLine = Math.abs(y - lastY) > Math.max(2, (size ?? lastSize ?? 10) * 0.4);
			if (movedLine) out += "\n";
		}
		out += str;
		if (item.hasEOL) out += "\n";
		if (y !== undefined) lastY = y;
		if (size !== undefined) lastSize = size;
	}
	return out
		.split("\n")
		.map((line) => line.replace(/[ \t]+/g, " ").trim())
		.filter((line, index, lines) => line !== "" || (index > 0 && lines[index - 1] !== ""))
		.join("\n")
		.trim();
}

/**
 * Extracts a PDF's text, page by page, with page markers when there is more than one page. Throws when the bytes are
 * not a PDF PDF.js can read; the caller turns that into a page error.
 */
export async function pdfToText(buffer: Uint8Array): Promise<PdfText> {
	PDFJS.disableWorker = true;
	const doc = await PDFJS.getDocument({ data: new Uint8Array(buffer) });
	try {
		let title: string | undefined;
		try {
			const metadata = await doc.getMetadata();
			const raw = metadata.info?.Title;
			if (typeof raw === "string" && raw.trim().length > 0) title = raw.trim().slice(0, 300);
		} catch {
			// A PDF without metadata still reads.
		}
		const pages = Math.min(doc.numPages, PDF_MAX_PAGES);
		const parts: string[] = [];
		for (let pageNumber = 1; pageNumber <= pages; pageNumber++) {
			const page = await doc.getPage(pageNumber);
			const content = await page.getTextContent();
			const text = pageText(content.items);
			if (text !== "") {
				parts.push(doc.numPages > 1 ? `<!-- Page ${pageNumber} -->\n\n${text}` : text);
			}
		}
		const truncated =
			doc.numPages > PDF_MAX_PAGES
				? `\n\n[Only the first ${PDF_MAX_PAGES} of ${doc.numPages} pages were read.]`
				: "";
		return {
			text: parts.join("\n\n") + truncated,
			pages: doc.numPages,
			...(title === undefined ? {} : { title }),
		};
	} finally {
		doc.destroy();
	}
}
