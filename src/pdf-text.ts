/**
 * Text from a PDF attachment, extracted in a worker thread that cannot take the server with it.
 *
 * The worker (pdf-worker.ts) runs pdf.js on the bytes. This side gives it a heap limit and a
 * deadline, and watches the process's memory for what the heap limit does not count (binary
 * buffers); it terminates the worker on any of the three, so a crafted PDF — a compression bomb, a page tree that
 * never ends — costs one thread and an error message, not the MCP server. The worker's own output
 * streams are captured and dropped: over stdio, a line pdf.js printed would land in the JSON-RPC
 * stream and break the session.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { PdfWorkerInput, PdfWorkerOutput } from "./pdf-worker.js";

export interface PdfLimits {
  /** Wall-clock budget for the whole extraction. */
  timeoutMs: number;
  /** Heap the worker may use (old generation), in MiB. */
  maxHeapMb: number;
  /**
   * Growth of the whole process's resident memory, in MiB, at which the worker is stopped. The heap
   * limit above does not cover binary buffers: measured 4 Dec 2026, a worker held to 64 MiB of heap
   * allocated 4,000 MB of `Uint8Array`s in 0.6 s untouched. Decompressing a stream is exactly that
   * kind of allocation, so a compression bomb is caught here and not there. 256 because four real
   * PDFs of 0.6 to 19 MB peaked at 0 to 62 MB of growth, and a 1 GB deflate bomb (1 MB of file)
   * stopped at 768 overshot it by the time the thread was gone (measured 4 Dec 2026).
   */
  maxGrowthMb: number;
  /** How often the growth is sampled, in ms. */
  sampleMs: number;
  maxPages: number;
  /** Characters collected before reading stops (the answer is cut to its own budget later). */
  maxChars: number;
}

export const PDF_LIMITS: PdfLimits = {
  timeoutMs: 20_000,
  maxHeapMb: 384,
  maxGrowthMb: 256,
  sampleMs: 20,
  maxPages: 500,
  maxChars: 2_000_000,
};

export type PdfText =
  | { ok: true; pages: number; pagesRead: number; text: string }
  | { ok: false; reason: "encrypted" | "corrupt" | "timeout" | "too large" | "unavailable" | "node too old" };

/**
 * The oldest Node that reads PDFs. pdf.js as bundled in unpdf 2.2.3 uses ES2025 globals that Node 20
 * lacks — `Promise.withResolvers` and `Iterator` (found by CI on 20.19, 4 Dec 2026: every PDF
 * failed). Supplying them piecemeal would trade one missing global for the next, so on an older Node
 * PDFs are refused with that reason and everything else works as before.
 */
export const PDF_MIN_NODE = 22;

export function pdfSupported(nodeVersion: string = process.versions.node): boolean {
  return Number(nodeVersion.split(".")[0]) >= PDF_MIN_NODE;
}

/** A PDF starts with `%PDF-`; the format allows junk before it, within the first kilobyte. */
export function isPdf(b: Buffer): boolean {
  return b.subarray(0, 1024).includes("%PDF-");
}

/**
 * The worker script. In a build it lies next to this file. Run from the sources (the tests), there
 * is no compiled sibling, and the built one in `dist/` is used — which is why the tests that reach it
 * need `npm run build` first, as CI does.
 */
export function pdfWorkerUrl(): URL {
  const sibling = new URL("./pdf-worker.js", import.meta.url);
  if (existsSync(fileURLToPath(sibling))) return sibling;
  return new URL("../dist/pdf-worker.js", import.meta.url);
}

export function pdfText(bytes: Buffer, limits: PdfLimits = PDF_LIMITS): Promise<PdfText> {
  if (!pdfSupported()) return Promise.resolve({ ok: false, reason: "node too old" });
  return new Promise((resolve) => {
    let settled = false;
    const input: PdfWorkerInput = { bytes: new Uint8Array(bytes), maxPages: limits.maxPages, maxChars: limits.maxChars };
    const worker = new Worker(pdfWorkerUrl(), {
      workerData: input,
      // Not the parent's flags: the smoke run started its probe with --input-type=module, which a
      // worker given a file refuses at once (4 Dec 2026), and --inspect or a heap flag would carry
      // over the same way.
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: limits.maxHeapMb, maxYoungGenerationSizeMb: 32 },
      stdout: true,
      stderr: true,
    });
    // Read and dropped, so a chatty parser neither reaches the protocol stream nor stalls on a full pipe.
    worker.stdout.resume();
    worker.stderr.resume();
    const done = (r: PdfText) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(watch);
      void worker.terminate();
      resolve(r);
    };
    const timer = setTimeout(() => done({ ok: false, reason: "timeout" }), limits.timeoutMs);
    const baseline = process.memoryUsage.rss();
    const watch = setInterval(() => {
      if (process.memoryUsage.rss() - baseline > limits.maxGrowthMb * 1048576) done({ ok: false, reason: "too large" });
    }, limits.sampleMs);
    watch.unref();
    worker.once("message", (out: PdfWorkerOutput) => done(out.ok ? out : { ok: false, reason: out.reason }));
    // Node's own failures carry an ERR_ code (the worker file missing, a flag refused): the reader
    // did not run, and that is not the PDF's fault. Anything else was thrown while parsing.
    worker.once("error", (err: NodeJS.ErrnoException) =>
      done({
        ok: false,
        reason:
          err.code === "ERR_WORKER_OUT_OF_MEMORY" ? "too large" : err.code?.startsWith("ERR_") ? "unavailable" : "corrupt",
      }),
    );
    worker.once("exit", () => done({ ok: false, reason: "corrupt" }));
  });
}
