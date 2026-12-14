export type SupportedMimeType =
  | "application/pdf"
  | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  | "text/markdown"
  | "text/plain"
  | "text/csv"
  | "application/json";

export const SUPPORTED_MIME_TYPES = new Set<string>([
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/markdown",
  "text/plain",
  "text/csv",
  "application/json",
]);

const EXT_TO_MIME: Record<string, SupportedMimeType> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
};

export function isSupportedMimeType(mime: string): mime is SupportedMimeType {
  return SUPPORTED_MIME_TYPES.has(mime);
}

export function mimeTypeFromExtension(filename: string): SupportedMimeType | null {
  const dot = filename.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT_TO_MIME[filename.slice(dot).toLowerCase()] ?? null;
}

async function extractPdfText(buffer: Buffer): Promise<string> {
  const { getDocumentProxy, extractText: pdfExtract } = await import("unpdf");
  const pdf = await getDocumentProxy(new Uint8Array(buffer));
  const { text } = await pdfExtract(pdf, { mergePages: true });
  return text.trim();
}

async function extractDocxText(buffer: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  const { value: html } = await mammoth.convertToHtml({ buffer });
  const TurndownService = (await import("turndown")).default;
  const td = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  return td.turndown(html).trim();
}

export async function extractText(buffer: Buffer, mimeType: SupportedMimeType): Promise<string> {
  switch (mimeType) {
    case "application/pdf":
      return extractPdfText(buffer);
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return extractDocxText(buffer);
    case "text/markdown":
    case "text/plain":
    case "text/csv":
    case "application/json":
      return buffer.toString("utf-8").trim();
  }
}
