import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isPdf, PDF_LIMITS, pdfSupported, pdfText, pdfWorkerUrl } from "../src/pdf-text.js";
import { AttachmentTextError, pdfAttachmentText } from "../src/attachment-text.js";
import { makePdf } from "./make-pdf.js";

// The worker runs as compiled JavaScript: from the sources that is dist/pdf-worker.js, which
// `npm run build` writes (CI builds before it tests). A stale build would test old worker code.
describe("the PDF worker build", () => {
  it("exists and is not older than its source", () => {
    const built = fileURLToPath(pdfWorkerUrl());
    expect(existsSync(built), "run `npm run build` first").toBe(true);
    const source = fileURLToPath(new URL("../src/pdf-worker.ts", import.meta.url));
    expect(statSync(built).mtimeMs, "dist/pdf-worker.js is older than src/pdf-worker.ts: run `npm run build`").toBeGreaterThanOrEqual(
      statSync(source).mtimeMs - 1000,
    );
  });
});

describe("isPdf", () => {
  it("recognises the signature at the start and within the first kilobyte", () => {
    expect(isPdf(Buffer.from("%PDF-1.7\n"))).toBe(true);
    expect(isPdf(Buffer.concat([Buffer.alloc(500, 0x20), Buffer.from("%PDF-1.4")]))).toBe(true);
  });

  it("does not look past the first kilobyte, and needs the whole marker", () => {
    expect(isPdf(Buffer.concat([Buffer.alloc(1100, 0x20), Buffer.from("%PDF-1.4")]))).toBe(false);
    expect(isPdf(Buffer.from("PDF-1.7"))).toBe(false);
    expect(isPdf(Buffer.from("date;km\n"))).toBe(false);
  });
});

describe("pdfSupported", () => {
  it("needs Node 22: the bundled pdf.js uses globals Node 20 lacks", () => {
    expect(pdfSupported("20.19.0")).toBe(false);
    expect(pdfSupported("21.7.3")).toBe(false);
    expect(pdfSupported("22.0.0")).toBe(true);
    expect(pdfSupported("26.14.0")).toBe(true);
  });

  it.runIf(!pdfSupported())("refuses on this older Node without starting a worker", async () => {
    expect(await pdfText(makePdf([["x"]]))).toEqual({ ok: false, reason: "node too old" });
  });
});

// CI runs Node 20 too; there the worker tests have nothing to run on (see pdfSupported).
describe.skipIf(!pdfSupported())("pdfText (worker)", () => {
  it("reads the text layer of every page, pages separated by a blank line", async () => {
    const r = await pdfText(makePdf([["Invoice 2026-117", "Total EUR 49.90"], ["Page two (terms)"]]));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.pages).toBe(2);
    expect(r.pagesRead).toBe(2);
    expect(r.text).toContain("Invoice 2026-117");
    expect(r.text).toContain("Total EUR 49.90");
    expect(r.text).toContain("Page two (terms)");
    expect(r.text.indexOf("Total EUR")).toBeLessThan(r.text.indexOf("Page two"));
    expect(r.text).toMatch(/49\.90\n\nPage two/);
  });

  it("stops at maxPages and says how many it read", async () => {
    const r = await pdfText(makePdf([["one"], ["two"], ["three"]]), { ...PDF_LIMITS, maxPages: 2 });
    expect(r).toMatchObject({ ok: true, pages: 3, pagesRead: 2 });
    if (r.ok) expect(r.text).not.toContain("three");
  });

  it("stops at the page that crosses maxChars", async () => {
    const r = await pdfText(makePdf([["a".repeat(50)], ["b".repeat(50)], ["c".repeat(50)]]), { ...PDF_LIMITS, maxChars: 60 });
    expect(r).toMatchObject({ ok: true, pages: 3, pagesRead: 2 });
  });

  it("returns empty text for a page with no text, as a scan has", async () => {
    const r = await pdfText(makePdf([[]]));
    expect(r).toMatchObject({ ok: true, pages: 1, text: "" });
  });

  it("reports a file that only starts like a PDF as corrupt", async () => {
    expect(await pdfText(Buffer.from("%PDF-1.7\u0000\u0001 not a pdf"))).toEqual({ ok: false, reason: "corrupt" });
  });

  // The guards are the point of the worker: a crafted file must cost one thread, not the server.
  it("stops a reading that outlasts its deadline", async () => {
    const r = await pdfText(makePdf([["slow"]]), { ...PDF_LIMITS, timeoutMs: 1 });
    expect(r).toEqual({ ok: false, reason: "timeout" });
  });

  it("stops a reading that outgrows its heap", async () => {
    // 4 MiB of heap cannot load pdf.js: the worker dies of memory, this process lives on.
    // (1 MiB is too little for V8 to start an isolate at all, and that is fatal to the whole
    // process, measured 4 Dec 2026; no limit here is set anywhere near it.)
    const r = await pdfText(makePdf([["x"]]), { ...PDF_LIMITS, maxHeapMb: 4 });
    expect(r).toEqual({ ok: false, reason: "too large" });
  });

  it("stops a reading that grows the process past maxGrowthMb", async () => {
    // Binary buffers are outside the heap limit; this guard is the one that catches them.
    const r = await pdfText(makePdf([["x"]]), { ...PDF_LIMITS, maxGrowthMb: 1, sampleMs: 1 });
    expect(r).toEqual({ ok: false, reason: "too large" });
  });

  it("does not hand the parent's Node flags to the worker", () => {
    // A real process started with a flag a file-based worker refuses. Changing process.execArgv at
    // run time would prove nothing: a worker takes the flags the process started with.
    const built = new URL("../dist/pdf-text.js", import.meta.url).href;
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        "const { pdfText } = await import(process.argv[1]); console.log(JSON.stringify(await pdfText(Buffer.from(process.argv[2], 'base64'))));",
        built,
        makePdf([["flags"]]).toString("base64"),
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? "{}")).toMatchObject({ ok: true });
  });

  it("keeps the protocol stream clean: nothing the worker prints reaches this process's stdout", async () => {
    const writes: unknown[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
      writes.push(chunk);
      return (orig as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
    try {
      await pdfText(Buffer.from("%PDF-1.7 broken xref 0 0 R trailer"));
      await pdfText(makePdf([["hello"]]));
    } finally {
      process.stdout.write = orig;
    }
    expect(writes).toEqual([]);
  });
});

describe("pdfAttachmentText (answer shape)", () => {
  const extracted = { text: "Invoice 2026-117\nTotal EUR 49.90", pages: 2, pagesRead: 2 };

  it("answers with one entry, the page count, and no pagesRead when every page was read", () => {
    expect(pdfAttachmentText(extracted, 1234, "invoice.pdf")).toEqual({
      format: "pdf",
      pages: 2,
      notListed: 0,
      entries: [{ name: "invoice.pdf", bytes: 1234, chars: 32, text: extracted.text }],
    });
  });

  it("names pagesRead when not every page was read", () => {
    expect(pdfAttachmentText({ ...extracted, pagesRead: 1 }, 1, "x.pdf").pagesRead).toBe(1);
  });

  it("cuts to maxChars and continues with offset, like any text", () => {
    const first = pdfAttachmentText(extracted, 1, "x.pdf", undefined, { maxChars: 10 });
    expect(first.entries[0]).toMatchObject({ text: "Invoice 20", truncated: true, nextOffset: 10 });
    const rest = pdfAttachmentText(extracted, 1, "x.pdf", undefined, { offset: 10 });
    expect(rest.entries[0].text).toBe("26-117\nTotal EUR 49.90");
  });

  it("refuses entry, which selects inside a ZIP", () => {
    expect(() => pdfAttachmentText(extracted, 1, "x.pdf", undefined, { entry: "*.csv" })).toThrow(/this attachment is a PDF/);
  });

  it("says a PDF without a text layer is a scan, instead of answering with nothing", () => {
    expect(() => pdfAttachmentText({ text: " \n\n ", pages: 3, pagesRead: 3 }, 1, "scan.pdf")).toThrow(AttachmentTextError);
    expect(() => pdfAttachmentText({ text: "", pages: 1, pagesRead: 1 }, 1, "scan.pdf")).toThrow(/1 page\) has no text layer/);
  });
});
