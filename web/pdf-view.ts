// Lazy legacy pdf.js with local worker/assets; scripts and XFA never run.
// Viewport-bounded canvases obey pixel/page caps and release offscreen pages.
// Replacement/removal/failure aborts fetch and destroys the worker document.

import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { CommentBox } from "./artifacts/artifact-state.js";

const MAX_PAGES = 100;
const MAX_CANVAS_PIXELS = 1 << 23;
const MAX_CACHE_ENTRIES = 16;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_FILE_BYTES = 32 * 1024 * 1024;
const MAX_WARM_DOCS = 12;
const WARM_TTL_MS = 24 * 60 * 60 * 1000;
const ASSETS = "/static/pdfjs/";

let library: Promise<typeof import("pdfjs-dist")> | null = null;
let sharedWorker: InstanceType<typeof import("pdfjs-dist").PDFWorker> | null =
  null;
const views = new Map<HTMLElement, AbortController>();
const pdfByteCache = new Map<
  string,
  { bytes: Uint8Array; touchedAt: number }
>();
let pdfCacheBytes = 0;

interface WarmDoc {
  url: string;
  doc: PDFDocumentProxy;
  destroy: () => void;
  touchedAt: number;
  activeViews: number;
  pins: number;
  closing: boolean;
}
const pdfDocCache = new Map<string, WarmDoc>();
const documents = new WeakMap<HTMLCanvasElement, WarmDoc>();

function pruneWarmCaches(now = Date.now()): void {
  for (const [url, entry] of pdfByteCache) {
    if (now - entry.touchedAt > WARM_TTL_MS) {
      pdfCacheBytes -= entry.bytes.byteLength;
      pdfByteCache.delete(url);
    }
  }
  for (const [url, entry] of pdfDocCache) {
    if (
      now - entry.touchedAt > WARM_TTL_MS &&
      entry.activeViews === 0 &&
      entry.pins === 0
    ) {
      pdfDocCache.delete(url);
      entry.closing = true;
      entry.destroy();
    }
  }
}

if (typeof window !== "undefined") {
  window.setInterval(() => pruneWarmCaches(), 15 * 60 * 1000);
}

function readCachedPdf(url: string): Uint8Array | null {
  const now = Date.now();
  pruneWarmCaches(now);
  const entry = pdfByteCache.get(url);
  if (!entry) return null;
  entry.touchedAt = now;
  pdfByteCache.delete(url);
  pdfByteCache.set(url, entry);
  return entry.bytes;
}

function writeCachedPdf(url: string, bytes: Uint8Array): void {
  if (bytes.byteLength > MAX_CACHED_FILE_BYTES) return;
  const now = Date.now();
  pruneWarmCaches(now);
  const existing = pdfByteCache.get(url);
  if (existing) {
    pdfCacheBytes -= existing.bytes.byteLength;
    pdfByteCache.delete(url);
  }
  while (
    pdfByteCache.size >= MAX_CACHE_ENTRIES ||
    pdfCacheBytes + bytes.byteLength > MAX_CACHE_BYTES
  ) {
    const oldest = pdfByteCache.keys().next().value;
    if (oldest === undefined) break;
    pdfCacheBytes -= pdfByteCache.get(oldest)!.bytes.byteLength;
    pdfByteCache.delete(oldest);
  }
  pdfByteCache.set(url, { bytes, touchedAt: now });
  pdfCacheBytes += bytes.byteLength;
}

function evictWarmDocs(): void {
  while (pdfDocCache.size > MAX_WARM_DOCS) {
    const victim = [...pdfDocCache.values()].find(
      (entry) => entry.activeViews === 0 && entry.pins === 0,
    );
    if (!victim) break;
    pdfDocCache.delete(victim.url);
    victim.closing = true;
    victim.destroy();
  }
}

/** Keep a PDF available for a pending crop even after its viewer closes. */
export function holdPdfPage(source: HTMLCanvasElement): {
  crop: (box: CommentBox) => Promise<HTMLCanvasElement>;
  release: () => void;
} {
  const held = documents.get(source);
  if (!held) throw new Error("PDF page unavailable");
  held.pins++;
  held.touchedAt = Date.now();
  const page = Number(source.dataset.page);
  let released = false;
  return {
    crop: (box) => cropPdfPage(held.doc, page, box),
    release: () => {
      if (released) return;
      released = true;
      held.pins--;
      if (!held.pins && held.closing && held.activeViews === 0) held.destroy();
    },
  };
}

/** Render a selected PDF region at 144 dpi, capped at 1568 px. */
async function cropPdfPage(
  doc: PDFDocumentProxy,
  pageNumber: number,
  box: CommentBox,
): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageNumber);
  const natural = page.getViewport({ scale: 1 });
  const scale = Math.min(
    2,
    1568 / Math.max(natural.width * box.w, natural.height * box.h),
  );
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width * box.w));
  canvas.height = Math.max(1, Math.round(viewport.height * box.h));
  await page.render({
    canvas,
    viewport,
    transform: [1, 0, 0, 1, -viewport.width * box.x, -viewport.height * box.y],
  }).promise;
  return canvas;
}

function pdfjs(): Promise<typeof import("pdfjs-dist")> {
  library ??= import("pdfjs-dist/legacy/build/pdf.mjs").then((mod) => {
    mod.GlobalWorkerOptions.workerSrc = `${ASSETS}pdf.worker.js`;
    return mod;
  });
  return library;
}

function note(text: string): HTMLElement {
  const element = document.createElement("div");
  element.className = "files-preview-note";
  element.textContent = text;
  return element;
}

/** Show the PDF at `url` in `container`, unless it already shows it. */
export function mountPdf(container: HTMLElement, url: string): void {
  if (container.dataset.pdfShown === url && views.has(container)) return;
  views.get(container)?.abort();
  const controller = new AbortController();
  views.set(container, controller);
  container.dataset.pdfShown = url;
  container.replaceChildren(note("Loading PDF…"));
  void show(container, url, controller.signal).catch((error: unknown) => {
    if (controller.signal.aborted) return;
    console.warn("PDF preview failed:", url, error);
    container.replaceChildren(
      note(
        error instanceof DOMException && error.name === "NotFoundError"
          ? error.message
          : "Couldn’t show this PDF. Download it to open it.",
      ),
    );
    controller.abort();
  });
}

/** Stop every PDF view inside `root`, and every view no longer on the page. */
export function releasePdfs(root?: Element): void {
  for (const [container, controller] of views) {
    if (container.isConnected && !root?.contains(container)) continue;
    controller.abort();
    views.delete(container);
    delete container.dataset.pdfShown;
  }
}

async function loadPdfBytes(
  url: string,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const cached = readCachedPdf(url);
  if (cached) return cached.slice();
  const response = await fetch(url, { signal, credentials: "same-origin" });
  if (response.status === 404)
    throw new DOMException(
      "File not found. Check the link or choose another file.",
      "NotFoundError",
    );
  if (!response.ok) throw new Error(`PDF fetch failed: ${response.status}`);
  const data = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  writeCachedPdf(url, data);
  // Copy before handing off because pdf.js transfers the buffer to its worker.
  return data.slice();
}

async function acquireDocument(
  url: string,
  signal: AbortSignal,
): Promise<WarmDoc> {
  const now = Date.now();
  pruneWarmCaches(now);
  const existing = pdfDocCache.get(url);
  if (existing && !existing.closing) {
    existing.touchedAt = now;
    existing.activeViews++;
    pdfDocCache.delete(url);
    pdfDocCache.set(url, existing);
    return existing;
  }
  const [lib, data] = await Promise.all([pdfjs(), loadPdfBytes(url, signal)]);
  signal.throwIfAborted();
  sharedWorker ??= new lib.PDFWorker();
  const task = lib.getDocument({
    data,
    worker: sharedWorker,
    enableXfa: false,
    cMapUrl: `${ASSETS}cmaps/`,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    iccUrl: `${ASSETS}iccs/`,
    wasmUrl: `${ASSETS}wasm/`,
  });
  const onAbortBeforeLoad = () => {
    void task.destroy();
  };
  signal.addEventListener("abort", onAbortBeforeLoad, { once: true });
  let doc: PDFDocumentProxy;
  try {
    doc = await task.promise;
  } finally {
    signal.removeEventListener("abort", onAbortBeforeLoad);
  }
  const warm: WarmDoc = {
    url,
    doc,
    destroy: () => void task.destroy(),
    touchedAt: Date.now(),
    activeViews: 1,
    pins: 0,
    closing: false,
  };
  pdfDocCache.set(url, warm);
  evictWarmDocs();
  return warm;
}

async function show(
  container: HTMLElement,
  url: string,
  signal: AbortSignal,
): Promise<void> {
  const held = await acquireDocument(url, signal);
  const drawing = new Map<HTMLCanvasElement, RenderTask>();
  const release = (canvas: HTMLCanvasElement) => {
    drawing.get(canvas)?.cancel();
    drawing.delete(canvas);
    canvas.width = 0;
    canvas.height = 0;
    delete canvas.dataset.drawn;
  };
  const observer = new IntersectionObserver(
    (entries) => {
      for (const seen of entries) {
        const canvas = seen.target as HTMLCanvasElement;
        if (!seen.isIntersecting) {
          // Keep rendered page bitmaps warm while a cached tab is detached.
          if (canvas.isConnected) release(canvas);
        } else if (!canvas.dataset.drawn) {
          canvas.dataset.drawn = "pending";
          held.touchedAt = Date.now();
          void drawPage(held.doc, canvas, container, drawing).catch(() => {
            if (canvas.dataset.drawn === "pending") delete canvas.dataset.drawn;
          });
        }
      }
    },
    {
      root: container.closest<HTMLElement>(".image-zoom-viewport") ?? null,
      rootMargin: "600px 0px",
    },
  );
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      for (const canvas of drawing.keys()) release(canvas);
      held.activeViews = Math.max(0, held.activeViews - 1);
      held.touchedAt = Date.now();
      if (held.closing && held.activeViews === 0 && held.pins === 0)
        held.destroy();
    },
    { once: true },
  );
  const first = (await held.doc.getPage(1)).getViewport({ scale: 1 });
  signal.throwIfAborted();
  const count = Math.min(held.doc.numPages, MAX_PAGES);
  container.dataset.pdfPages = count === 1 ? "single" : "multi";
  if (first.width > 0 && first.height > 0)
    container.style.setProperty(
      "--image-aspect",
      String(first.width / first.height),
    );
  const pages = Array.from({ length: count }, (_, index) => {
    const canvas = document.createElement("canvas");
    canvas.className = "files-pdf-page";
    documents.set(canvas, held);
    canvas.dataset.page = String(index + 1);
    canvas.width = 0;
    canvas.height = 0;
    canvas.setAttribute("role", "img");
    canvas.setAttribute(
      "aria-label",
      `Page ${index + 1} of ${held.doc.numPages}`,
    );
    canvas.style.aspectRatio = `${first.width} / ${first.height}`;
    return canvas;
  });
  container.replaceChildren(
    ...pages.map((canvas) => {
      const frame = document.createElement("div");
      frame.className = "files-pdf-frame report-box-frame";
      frame.dataset.page = canvas.dataset.page;
      frame.append(canvas);
      return frame;
    }),
  );
  if (held.doc.numPages > count)
    container.append(
      note(
        `Showing the first ${count} of ${held.doc.numPages} pages. Download the file to see the rest.`,
      ),
    );
  for (const canvas of pages) observer.observe(canvas);
  container.dispatchEvent(new Event("recurse:pdf-pages", { bubbles: true }));
}

async function drawPage(
  doc: PDFDocumentProxy,
  canvas: HTMLCanvasElement,
  container: HTMLElement,
  drawing: Map<HTMLCanvasElement, RenderTask>,
): Promise<void> {
  const page = await doc.getPage(Number(canvas.dataset.page));
  // Invariant: Released while the page loaded: it scrolled away or the view
  // closed.
  if (canvas.dataset.drawn !== "pending") return;
  const natural = page.getViewport({ scale: 1 });
  const width = container.clientWidth || natural.width;
  const maxDpr = container.dataset.pdfPages === "single" ? 3 : 2;
  const ratio = Math.min(Math.max(window.devicePixelRatio || 1, 2), maxDpr);
  let scale = (width / natural.width) * ratio;
  const area = natural.width * natural.height * scale * scale;
  if (area > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / area);
  const viewport = page.getViewport({ scale });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.aspectRatio = `${natural.width} / ${natural.height}`;
  const task = page.render({ canvas, viewport });
  drawing.set(canvas, task);
  try {
    await task.promise;
    canvas.dataset.drawn = "true";
  } finally {
    if (drawing.get(canvas) === task) drawing.delete(canvas);
    page.cleanup();
  }
}
