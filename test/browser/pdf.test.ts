import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Check } from "typebox/value";
import { BrowserClient } from "../../extensions/browser/broker/client.ts";
import { MAX_PDF_BYTES } from "../../extensions/browser/core/types.ts";
import { extractPdf } from "../../extensions/browser/pdf.ts";
import { SnapshotStore } from "../../extensions/browser/snapshots.ts";
import { copySnapshotTree } from "../../extensions/browser/snapshot-copy.ts";
import { createWebTools } from "../../extensions/browser/web/index.ts";
import { createWebSnapshotReadTool, webSnapshotReadOutputSchema } from "../../extensions/browser/web/snapshot-read.ts";
import { fixtureServer, isolateBrokers } from "./helpers.ts";

// A minimal valid PDF with two different text pages and one blank physical page.
function pdfFixture(padding = 0): Buffer {
  const stream = (text: string) => {
    const body = text ? `BT /F1 20 Tf 40 700 Td (${text}) Tj ET` : "";
    return `<< /Length ${body.length} >>\nstream\n${body}\nendstream`;
  };
  const page = (content: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents ${content} 0 R >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>",
    page(7), page(8), page(9),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("First PDF page"), stream("Second PDF page"), stream(""),
    "<< /Title (Fixture paper) >>",
  ];
  if (padding) objects.push(`<< /Length ${padding} >>\nstream\n${" ".repeat(padding)}\nendstream`);
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 10 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

const context = {} as ExtensionToolContext;
const pdf = pdfFixture();

test("PDF text includes physical pages and warns when text is missing", async () => {
  const extracted = await extractPdf(pdf);
  assert.equal(extracted.title, "Fixture paper");
  assert.equal(extracted.pageCount, 3);
  assert.equal(extracted.markdown, "## Page 1\n\nFirst PDF page\n\n## Page 2\n\nSecond PDF page\n\n## Page 3\n\nNo extractable text on this page.");
  assert.match(extracted.warnings.join(" "), /1 PDF pages have no extractable text/);
  await assert.rejects(extractPdf(Buffer.from("%PDF-1.4\ninvalid")), /could not process the PDF/);
  await assert.rejects(extractPdf(pdf, AbortSignal.abort(new Error("cancel extraction"))), /cancel extraction/);
});

test("saved PDF pages render offline and survive a fork; invalid page requests fail", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "phi-pdf-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new SnapshotStore({ directory: path.join(root, "source") });
  const source = Buffer.from(pdf);
  const saving = store.save({ kind: "fetch", metadata: { pageCount: 3 }, pdf: source, md: "Saved PDF" });
  source.fill(0);
  const info = await saving;
  assert.deepEqual(info.available, ["md", "json", "page"]);
  assert.deepEqual(await readFile(info.paths.page!), pdf);
  const destination = path.join(root, "fork");
  await copySnapshotTree(store.directory, destination);
  const restored = new SnapshotStore({ directory: destination });
  const tool = createWebSnapshotReadTool(restored);
  const read = (page: number) => tool.execute("page", { snapshot: info.id, format: "page", page }, undefined, undefined, context);
  const first = await read(1);
  const second = await read(2);
  assert.equal(first.details.page, 1);
  assert.equal(first.content[0]?.type, "image");
  assert.equal(second.content[0]?.type, "image");
  assert.notDeepEqual(first.content[0], second.content[0], "different physical pages render differently");
  assert.ok(Check(webSnapshotReadOutputSchema, first.structuredContent));
  assert.ok(!JSON.stringify(first).includes(root));
  await assert.rejects(read(4), /PDF|pdftoppm/);
  await assert.rejects(tool.execute("invalid", { snapshot: info.id, format: "page" }, undefined, undefined, context), /page number/);
  await assert.rejects(tool.execute("invalid", { snapshot: info.id, page: 1 }, undefined, undefined, context), /requires format/);
  await assert.rejects(tool.execute("invalid", { snapshot: info.id, format: "page", page: 1, cursor: "invalid" }, undefined, undefined, context), /Invalid cursor/);
  await assert.rejects(tool.execute("cancel", { snapshot: info.id, format: "page", page: 1 }, AbortSignal.abort(new Error("cancel render")), undefined, context), /cancel render/);
  const html = await restored.save({ kind: "fetch", metadata: {}, md: "HTML" });
  await assert.rejects(tool.execute("invalid", { snapshot: html.id, format: "page", page: 1 }, undefined, undefined, context), /page unavailable/);
  const limited = new SnapshotStore({ directory: path.join(root, "limited"), maxBytes: 8 * 1024 });
  const omitted = await limited.save({ kind: "fetch", metadata: {}, pdf, md: "Text" });
  assert.deepEqual(omitted.available, ["md", "json"]);
  assert.match(omitted.warnings.join(" "), /Original PDF omitted/);
});

for (const browser of ["chromium", "firefox"] as const) {
  test(`${browser}: web_fetch captures authenticated PDF bytes after redirect and reads saved pages`, { timeout: 20_000 }, async t => {
    const root = await isolateBrokers(t);
    let pdfRequests = 0;
    const base = await fixtureServer(t, (req, res) => {
      if (req.url === "/login") {
        res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "fixture=yes; HttpOnly; Path=/" });
        res.end("<main>Authenticated fixture</main>");
      } else if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/document" }); res.end();
      } else if (req.url === "/document" && req.headers.cookie === "fixture=yes") {
        pdfRequests++;
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length, "Cache-Control": "no-store" });
        res.end(pdf);
      } else if (req.url === "/cached") {
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length, "Cache-Control": "max-age=60" });
        res.end(pdf);
      } else if (req.url === "/chunked") {
        res.writeHead(200, { "Content-Type": "application/pdf", "Cache-Control": "no-store" });
        res.end(pdf);
      } else if (req.url === "/too-large") {
        const body = Buffer.alloc(MAX_PDF_BYTES + 1);
        pdf.copy(body);
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": body.length });
        res.end(body);
      } else if (req.url === "/compressed") {
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Encoding": "gzip", "Cache-Control": "no-store" });
        res.end(gzipSync(pdf));
      } else if (req.url === "/broken") {
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": "15" });
        res.end("%PDF-1.4\nBROKEN");
      } else {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end("<main>Ordinary HTML after the PDF</main>");
      }
    });
    const client = new BrowserClient({ source: { browser, profileDir: path.join(root, browser), headless: true }, session: "pdf", idleMs: 100 });
    const snapshots = new SnapshotStore({ directory: path.join(root, "snapshots") });
    const web = createWebTools({ browser: () => client, snapshots, settings: { backend: "browser" }, onAttention: async () => assert.fail("PDF must not request human intervention") });
    try {
      await client.list();
      const fetch = (route: string) => web.tools[1].execute(route, { url: base + route }, AbortSignal.timeout(12_000), undefined, context);
      await fetch("/login");
      const result = await fetch("/redirect");
      assert.equal(result.details.url, base + "/document");
      assert.equal(result.details.title, "Fixture paper");
      assert.equal(result.details.pageCount, 3);
      assert.match(result.content[1]?.type === "text" ? result.content[1].text : "", /PDF pages: 3/);
      const id = result.details.snapshot!;
      assert.deepEqual(result.details.available, ["md", "json", "page"]);
      assert.match(result.content[0]?.type === "text" ? result.content[0].text : "", /## Page 2\n\nSecond PDF page/);
      const info = await snapshots.info(id);
      assert.deepEqual(await readFile(info.paths.page!), pdf);
      const saved = JSON.parse(JSON.parse((await snapshots.read(id, "json")).text!).chunk);
      assert.equal(saved.metadata.pageCount, 3);
      assert.equal(saved.metadata.contentType, "application/pdf");
      const page = await web.tools[2].execute("render", { snapshot: id, format: "page", page: 2 }, undefined, undefined, context);
      assert.equal(page.content[0]?.type, "image");
      assert.equal(pdfRequests, 1, "rendering uses the captured authenticated response instead of refetching");
      await fetch("/cached");
      const cached = await fetch("/cached");
      assert.deepEqual(await readFile((await snapshots.info(cached.details.snapshot!)).paths.page!), pdf);
      const chunked = await fetch("/chunked");
      assert.deepEqual(await readFile((await snapshots.info(chunked.details.snapshot!)).paths.page!), pdf);
      if (browser === "chromium") {
        const compressed = await fetch("/compressed");
        assert.deepEqual(await readFile((await snapshots.info(compressed.details.snapshot!)).paths.page!), pdf);
      } else await assert.rejects(fetch("/compressed"), /cannot safely bound decoded PDF bytes/);
      await assert.rejects(fetch("/too-large"), /128 MiB/);
      await assert.rejects(fetch("/broken"), /could not process the PDF/);
      const html = await fetch("/html");
      assert.match(html.content[0]?.type === "text" ? html.content[0].text : "", /Ordinary HTML after the PDF/);
    } finally { await web.close(); await client.close(); }
  });

  test(`${browser}: captures and renders a PDF near the 128 MiB limit`, { timeout: 20_000, skip: process.env.PI_BROWSER_LARGE_PDF !== "1" }, async t => {
    const root = await isolateBrokers(t);
    const large = pdfFixture(MAX_PDF_BYTES - 4096);
    assert.ok(large.length <= MAX_PDF_BYTES && large.length > MAX_PDF_BYTES - 4096);
    const base = await fixtureServer(t, (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": large.length, "Cache-Control": "no-store" });
      res.end(large);
    });
    const client = new BrowserClient({ source: { browser, profileDir: path.join(root, browser), headless: true }, session: "large-pdf", idleMs: 100 });
    const snapshots = new SnapshotStore({ directory: path.join(root, "snapshots") });
    const web = createWebTools({ browser: () => client, snapshots, settings: { backend: "browser" } });
    try {
      const result = await web.tools[1].execute("large", { url: base }, undefined, undefined, context);
      assert.equal(result.details.pageCount, 3);
      const info = await snapshots.info(result.details.snapshot!);
      assert.ok((await readFile(info.paths.page!)).equals(large));
      const page = await web.tools[2].execute("render", { snapshot: info.id, format: "page", page: 2 }, undefined, undefined, context);
      assert.equal(page.content[0]?.type, "image");
    } finally { await web.close(); await client.close(); }
  });
}
