// Capture the original top-level PDF response, not the browser's viewer document.
import { object, type CdpSession } from "./cdp.ts";
import { BidiCommandError, type Bidi } from "./bidi.ts";
import { MAX_PDF_BYTES, type FetchNavigation, type OperationOptions } from "./types.ts";

const PDF_LIMIT = `${MAX_PDF_BYTES / 1024 / 1024} MiB`;
const PDF_TRANSFER_TIMEOUT_MS = 20_000;

type PdfResponse = Exclude<FetchNavigation, { kind: "page" }>;
type Navigate = (pdfReady: (navigation: string) => boolean | undefined) => Promise<string | undefined>;

function pdfError(url: string, error: string): PdfResponse {
  return { kind: "pdf-error", url, error };
}

function pdfBytes(url: string, data: unknown): PdfResponse {
  if (typeof data !== "string" || data.length > Math.ceil(MAX_PDF_BYTES / 3) * 4) return pdfError(url, `PDF exceeds the ${PDF_LIMIT} capture limit or its bytes are unavailable.`);
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_PDF_BYTES) return pdfError(url, `PDF exceeds the ${PDF_LIMIT} capture limit.`);
  if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-"))) return pdfError(url, "Response does not contain PDF bytes.");
  return { kind: "pdf", url, data };
}

function isPdf(value: unknown): boolean {
  return typeof value === "string" && value.split(";", 1)[0]!.trim().toLowerCase() === "application/pdf";
}

function isRedirect(status: unknown): boolean {
  return typeof status === "number" && status >= 300 && status < 400;
}

/** Chromium's Network.getResponseBody returns the generated HTML wrapper for PDFs.
 * Stream the original response before the viewer replaces it, then fulfill the
 * same request with its decoded bytes. No second network request is made.
 */
export async function captureChromiumPdf(cdp: CdpSession, frame: string, navigate: Navigate, closeTab: () => Promise<void>, options: OperationOptions): Promise<FetchNavigation> {
  let pdf: PdfResponse | undefined;
  let collecting = true;
  const tasks = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const deadline = Date.now() + options.timeoutMs!;
  const unsubscribe = cdp.onEvent((method, params) => {
    if (method !== "Fetch.requestPaused" || !collecting) return;
    const task = (async () => {
      const requestId = params.requestId;
      const headers = Array.isArray(params.responseHeaders) ? params.responseHeaders.map(object) : [];
      const mime = headers.find(header => String(header.name).toLowerCase() === "content-type")?.value;
      if (params.frameId !== frame || params.resourceType !== "Document" || !isPdf(mime) || isRedirect(params.responseStatusCode)) {
        await cdp.request("Fetch.continueResponse", { requestId }, 3_000);
        return;
      }
      const url = String(object(params.request).url);
      if (params.responseStatusCode !== 200) {
        pdf = pdfError(url, "PDF response was not a complete HTTP 200 document.");
        await cdp.request("Fetch.continueResponse", { requestId }, 3_000);
        return;
      }
      const data = await streamPdf(cdp, requestId, deadline, options.signal);
      if (!data) {
        pdf = pdfError(url, `PDF exceeds the ${PDF_LIMIT} capture limit.`);
        await cdp.request("Fetch.failRequest", { requestId, errorReason: "Aborted" }, 3_000);
        return;
      }
      const encoded = data.toString("base64");
      pdf = pdfBytes(url, encoded);
      // The stream is decoded. Preserve response metadata except the original
      // transport framing and compression, which no longer describe this body.
      await cdp.request("Fetch.fulfillRequest", {
        requestId, responseCode: 200, body: encoded,
        responseHeaders: headers.filter(header => !["content-length", "content-encoding", "transfer-encoding"].includes(String(header.name).toLowerCase())),
      }, PDF_TRANSFER_TIMEOUT_MS);
    })().catch(error => { failures.push(error); });
    tasks.add(task);
    void task.then(() => tasks.delete(task));
  });
  try {
    await cdp.request("Fetch.enable", { patterns: [{ resourceType: "Document", requestStage: "Response" }] }, 3_000);
    await navigate(() => pdf === undefined ? undefined : true);
  } catch (error) {
    failures.push(error);
  }
  collecting = false;
  // Closing the target interrupts a pending stream read on cancellation.
  if (options.signal?.aborted && tasks.size) {
    try { await closeTab(); }
    catch (error) { throw new AggregateError([options.signal.reason, error], "PDF capture cancelled; tab closure could not be confirmed."); }
    finally { await Promise.all(tasks); unsubscribe(); }
    throw options.signal.reason;
  }
  try {
    // Disabling while a body read is pending is undefined in CDP.
    await Promise.all(tasks);
    if (failures.length) throw new AggregateError(failures, "PDF response capture failed.");
    await cdp.request("Fetch.disable", {}, 3_000);
  } catch (error) {
    try { await closeTab(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "PDF response capture failed and tab closure could not be confirmed."); }
    throw new Error("PDF response capture failed; the affected research tab was closed.", { cause: error });
  } finally { unsubscribe(); }
  return pdf ?? { kind: "page" };
}

async function streamPdf(cdp: CdpSession, requestId: unknown, deadline: number, signal?: AbortSignal): Promise<Buffer | undefined> {
  const remaining = () => {
    signal?.throwIfAborted();
    const time = deadline - Date.now();
    if (time <= 0) throw new Error("PDF response capture timed out.");
    return time;
  };
  const { stream } = await cdp.request("Fetch.takeResponseBodyAsStream", { requestId }, remaining());
  if (typeof stream !== "string") throw new Error("Chromium did not return a PDF response stream.");
  let size = 0;
  const chunks: Buffer[] = [];
  let failure: unknown;
  try {
    for (;;) {
      const result = await cdp.request("IO.read", { handle: stream, size: 4 * 1024 * 1024 }, remaining());
      if (typeof result.data !== "string") throw new Error("Chromium returned an invalid PDF stream chunk.");
      const chunk = Buffer.from(result.data, result.base64Encoded === true ? "base64" : "utf8");
      size += chunk.length;
      if (size > MAX_PDF_BYTES) return undefined;
      chunks.push(chunk);
      if (result.eof === true) return Buffer.concat(chunks, size);
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await cdp.request("IO.close", { handle: stream }, 3_000); }
    catch (cleanup) {
      if (failure) throw new AggregateError([failure, cleanup], "PDF stream read and cleanup failed.");
      throw cleanup;
    }
  }
}

/** Firefox's data collector is scoped to this research tab's navigation. */
export async function captureFirefoxPdf(bidi: Bidi, context: string, navigate: Navigate, closeTab: () => Promise<void>): Promise<FetchNavigation> {
  let collector: unknown;
  try {
    collector = (await bidi.request("network.addDataCollector", { dataTypes: ["response"], maxEncodedDataSize: MAX_PDF_BYTES, contexts: [context] }, 3_000)).collector;
  } catch (error) {
    // Older Firefox versions may not implement collection. Ordinary HTML
    // still works; PDF viewer inspection reports that no bytes were captured.
    if (error instanceof BidiCommandError && /unknown command|unsupported operation/i.test(error.message)) {
      await navigate(() => undefined);
      return { kind: "page" };
    }
    try { await closeTab(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "Firefox PDF collector setup failed and tab closure could not be confirmed."); }
    throw error;
  }
  if (typeof collector !== "string") {
    await closeTab();
    throw new Error("Firefox did not return a PDF data collector ID; the research tab was closed.");
  }
  const responses = new Map<string, { request: string; url: string; status: unknown; compressed: boolean; bodySize: unknown; completed: boolean }>();
  const unsubscribe = bidi.onEvent((method, params) => {
    if ((method !== "network.responseStarted" && method !== "network.responseCompleted") || params.context !== context || typeof params.navigation !== "string") return;
    const response = object(params.response);
    const request = object(params.request).request;
    if (isPdf(response.mimeType) && !isRedirect(response.status) && typeof request === "string" && typeof response.url === "string") {
      const compressed = (Array.isArray(response.headers) ? response.headers.map(object) : []).some(header =>
        String(header.name).toLowerCase() === "content-encoding" && String(object(header.value).value).trim().toLowerCase() !== "identity");
      responses.set(params.navigation, { request, url: response.url, status: response.status, compressed, bodySize: response.bodySize, completed: method === "network.responseCompleted" });
    }
  });
  let subscription: unknown;
  let result: FetchNavigation | undefined;
  const failures: unknown[] = [];
  try {
    subscription = (await bidi.request("session.subscribe", { events: ["network.responseStarted", "network.responseCompleted"], contexts: [context] }, 3_000)).subscription;
    if (typeof subscription !== "string") throw new Error("Firefox did not return a PDF event subscription ID.");
    const navigation = await navigate(id => responses.get(id)?.completed);
    const response = navigation && responses.get(navigation);
    if (!response) result = { kind: "page" };
    else if (response.status !== 200) result = pdfError(response.url, "PDF response was not a complete HTTP 200 document.");
    // BiDi limits the encoded size, not the decoded bytes returned by getData.
    else if (response.compressed) result = pdfError(response.url, "Firefox cannot safely bound decoded PDF bytes for a compressed HTTP response.");
    else if (typeof response.bodySize === "number" && response.bodySize > MAX_PDF_BYTES) result = pdfError(response.url, `PDF exceeds the ${PDF_LIMIT} capture limit.`);
    else {
      try {
        const data = object((await bidi.request("network.getData", { request: response.request, dataType: "response", collector }, PDF_TRANSFER_TIMEOUT_MS)).bytes);
        result = pdfBytes(response.url, data.type === "base64" ? data.value : undefined);
      } catch (error) {
        if (!(error instanceof BidiCommandError)) throw error;
        result = pdfError(response.url, `Firefox could not capture the complete PDF within the ${PDF_LIMIT} limit.`);
      }
    }
  } catch (error) { failures.push(error); }
  finally {
    unsubscribe();
    const cleanup = await Promise.allSettled([
      bidi.request("network.removeDataCollector", { collector }, 3_000),
      ...(typeof subscription === "string" ? [bidi.request("session.unsubscribe", { subscriptions: [subscription] }, 3_000)] : []),
    ]);
    const cleanupFailures = cleanup.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    failures.push(...cleanupFailures);
    if (cleanupFailures.length || typeof subscription !== "string") {
      try { await closeTab(); }
      catch (error) { failures.push(error); }
      throw new AggregateError(failures, "Firefox PDF collector cleanup failed; research tab closure was attempted.");
    }
  }
  if (failures.length) throw new AggregateError(failures, "Firefox PDF response capture failed.");
  return result!;
}
