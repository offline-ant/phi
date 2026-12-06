// Convert captured PDF bytes without giving Poppler a URL or a host file path.
import { execFile } from "node:child_process";

const TEXT_BYTES = 4 * 1024 * 1024;
const IMAGE_BYTES = 1024 * 1024;
const MAX_PAGES = 2000;

function poppler(command: string, args: string[], pdf: Buffer, limit: number, signal?: AbortSignal): Promise<Buffer> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      encoding: "buffer", maxBuffer: limit, timeout: 10_000, killSignal: "SIGKILL", signal,
      env: { ...process.env, LC_ALL: "C" },
    }, (error, stdout) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      if (!error) { resolve(stdout); return; }
      const code = (error as NodeJS.ErrnoException).code;
      reject(new Error(code === "ENOENT" ? `PDF support requires Poppler's ${command} executable on the Pi host.`
        : code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? `${command} exceeded its PDF output limit.`
        : error.killed ? `${command} exceeded its PDF processing deadline.`
        : `${command} could not process the PDF (invalid, encrypted, or unsupported document).`));
    });
    // The process can exit before consuming the input, e.g. for a malformed PDF.
    child.stdin!.on("error", () => {});
    child.stdin!.end(pdf);
  });
}

export interface PdfText {
  title: string;
  pageCount: number;
  markdown: string;
  warnings: string[];
}

/** Extract reading-order text with physical page numbers; do not infer document structure. */
export async function extractPdf(pdf: Buffer, signal?: AbortSignal): Promise<PdfText> {
  const info = (await poppler("pdfinfo", ["-enc", "UTF-8", "-"], pdf, 64 * 1024, signal)).toString("utf8");
  // PDF metadata precedes the actual page count and may contain newlines.
  const pageCount = Number(Array.from(info.matchAll(/^Pages:[ \t]*(\d+)$/gm)).at(-1)?.[1]);
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new Error("PDF page count is unavailable.");
  const title = (/^Title:[ \t]*(.*)$/m.exec(info)?.[1] ?? "").trim().slice(0, 1000);
  const pages = Math.min(pageCount, MAX_PAGES);
  const raw = (await poppler("pdftotext", ["-enc", "UTF-8", "-eol", "unix", "-f", "1", "-l", String(pages), "-", "-"], pdf, TEXT_BYTES, signal)).toString("utf8");
  const text = raw.split("\f");
  if (text.length !== pages + 1 || text.at(-1) !== "") throw new Error("PDF text extraction did not preserve all expected page boundaries.");
  const warnings = ["PDF text extraction does not include images or guarantee exact layout; use the saved page image for visual evidence."];
  if (pages < pageCount) warnings.push(`Text extraction limited to the first ${pages} of ${pageCount} PDF pages.`);
  let emptyPages = 0;
  const markdown = text.slice(0, pages).map((value, index) => {
    const content = value.trim();
    if (!content) emptyPages++;
    return `## Page ${index + 1}\n\n${content || "No extractable text on this page."}`;
  }).join("\n\n");
  if (emptyPages) warnings.push(`${emptyPages} PDF pages have no extractable text; view the page images. OCR is not performed.`);
  return { title, pageCount, markdown, warnings };
}

/** Render exactly one physical PDF page. Poppler writes PNG to stdout. */
export async function renderPdfPage(pdf: Buffer, page: number, signal?: AbortSignal): Promise<Buffer> {
  return poppler("pdftoppm", ["-f", String(page), "-l", String(page), "-scale-to", "1440", "-singlefile", "-png", "-"], pdf, IMAGE_BYTES, signal);
}
