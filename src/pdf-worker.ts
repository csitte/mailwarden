/**
 * The PDF text extraction itself, run in a worker thread by pdf-text.ts and nowhere else.
 *
 * A PDF is a stranger's file. Parsing one can cost memory and time out of all proportion to its
 * size (a compressed stream that unpacks to gigabytes, a page tree that loops), and in the main
 * thread that would take the whole MCP server down with it. Here it can only take down this
 * thread: the parent sets a heap limit and a deadline and terminates it on either.
 *
 * pdf.js comes as unpdf's serverless build, which carries no `eval` and no `new Function` (checked
 * at 2.2.3; this pdf.js no longer has an `isEvalSupported` switch at all), so font programs cannot
 * be turned into code. Fonts, images, XFA forms and scripting
 * are not needed for text and are switched off.
 */
import { parentPort, workerData } from "node:worker_threads";
import { getDocumentProxy } from "unpdf";

export interface PdfWorkerInput {
  bytes: Uint8Array;
  /** Pages read at most; the rest are counted, not opened. */
  maxPages: number;
  /** Characters collected at most; reading stops at the page that crosses it. */
  maxChars: number;
}

export type PdfWorkerOutput =
  | { ok: true; pages: number; pagesRead: number; text: string }
  | { ok: false; reason: "encrypted" | "corrupt"; detail: string };

async function run(input: PdfWorkerInput): Promise<PdfWorkerOutput> {
  let doc;
  try {
    doc = await getDocumentProxy(input.bytes, {
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      stopAtErrors: false,
      verbosity: 0,
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    const detail = err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
    return { ok: false, reason: name === "PasswordException" ? "encrypted" : "corrupt", detail };
  }
  const pages = doc.numPages;
  const parts: string[] = [];
  let chars = 0;
  let pagesRead = 0;
  for (let i = 1; i <= Math.min(pages, input.maxPages); i++) {
    const page = await doc.getPage(i);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if ("str" in item) {
        text += item.str;
        if (item.hasEOL) text += "\n";
      }
    }
    page.cleanup();
    parts.push(text.trimEnd());
    chars += text.length;
    pagesRead = i;
    if (chars >= input.maxChars) break;
  }
  // No teardown: the parent terminates this thread as soon as the answer is posted.
  return { ok: true, pages, pagesRead, text: parts.join("\n\n") };
}

if (parentPort) {
  const port = parentPort;
  run(workerData as PdfWorkerInput).then(
    (out) => port.postMessage(out),
    (err: unknown) =>
      port.postMessage({
        ok: false,
        reason: "corrupt",
        detail: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
      } satisfies PdfWorkerOutput),
  );
}
