// Types for the PDF.js build shipped inside `pdf-parse` (v1.10.100), which this plugin imports directly: the old
// build is plain CommonJS with no `import.meta`, dynamic import or native module, so it bundles into a Pi Roam facet.

declare module "pdf-parse/lib/pdf.js/v1.10.100/build/pdf.js" {
	export type PdfTextItem = { str?: string; transform?: number[]; hasEOL?: boolean };
	export type PdfPage = {
		getTextContent(): Promise<{ items: PdfTextItem[] }>;
	};
	export type PdfDocument = {
		numPages: number;
		getPage(pageNumber: number): Promise<PdfPage>;
		getMetadata(): Promise<{ info?: Record<string, unknown> }>;
		destroy(): void;
	};
	const PDFJS: {
		version: string;
		disableWorker?: boolean;
		getDocument(source: { data: Uint8Array }): Promise<PdfDocument>;
	};
	export default PDFJS;
}
