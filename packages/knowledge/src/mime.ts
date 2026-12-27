export const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  markdown: 'text/markdown',
  html: 'text/html',
  csv: 'text/csv',
  text: 'text/plain',
} as const;
export type SupportedMime = (typeof MIME)[keyof typeof MIME];

const BY_EXTENSION: Record<string, SupportedMime> = {
  pdf: MIME.pdf,
  docx: MIME.docx,
  md: MIME.markdown,
  mdx: MIME.markdown,
  markdown: MIME.markdown,
  html: MIME.html,
  htm: MIME.html,
  csv: MIME.csv,
  txt: MIME.text,
};
export const UPLOAD_EXTENSIONS = Object.keys(BY_EXTENSION);

/** The type by file name. Browsers report no or odd types for Markdown and CSV, so the name decides. */
export function mimeForFile(name: string): SupportedMime | null {
  return BY_EXTENSION[/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''] ?? null;
}
