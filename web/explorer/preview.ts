// Previews Explorer files below the tree (phones) or one per dock tab with the
// Files pane's renderers (Markdown, text, pdf.js, checked raster images) and
// HTML in the Artifacts' offline sandbox, its source a toggle away. Others show
// their size and a download link; credential files show the server's refusal.
import { html, nothing, render, type TemplateResult } from "lit";
import { guard } from "lit/directives/guard.js";
import { keyed } from "lit/directives/keyed.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { backendFor } from "../backends/backend.js";
import { attachmentSize } from "../agent-attachments.js";
import { htmlEmbed, renderDocumentMarkdown } from "../document-markdown.js";
import { fileViewer } from "../file-viewer.js";
import { highlightSource } from "../source-preview.js";
import {
  CHANGES_ICON,
  CLOSE_ICON,
  COPY_ICON,
  MESSAGE_ICON,
  PEN_ICON,
  REFRESH_ICON,
} from "../icons.js";
import { drawOn } from "../image-preview/drawing.js";
import { installImageZoom } from "../image-preview/zoom.js";
import { installBoxComments } from "../files/box-comments.js";
import { drawImage, syncDraw } from "../files/detail.js";
import { mountPdf, releasePdfs } from "../pdf-view.js";
import { viewImage } from "../files.js";
import {
  absolutePath,
  baseName,
  changeMarks,
  changed,
  copyPath,
  insertPath,
  offExplorerChange,
  onExplorerChange,
  parentPath,
  showChanges,
  treeFor,
  treeUrl,
} from "./state.js";
import { commentMount, type CommentPane } from "../artifacts/artifact-state.js";
import { renderComments } from "../artifacts/comment-bar.js";
import {
  claimComments,
  dropComments,
  reanchor,
} from "../artifacts/selection-comments.js";

interface Preview {
  cid: string;
  path: string;
  status: "loading" | "ready" | "error";
  kind?: "text" | "image" | "pdf" | "binary";
  text?: string;
  truncated?: boolean;
  size?: number;
  detail?: string;
  revision?: number;
}

interface PreviewEl extends HTMLElement {
  _explorerKey?: string;
  _markdownAbort?: AbortController;
  _rs?: CommentPane["_rs"];
  /** Show an HTML file's markup instead of its page. */
  _htmlSource?: boolean;
}

let previewRevision = 0;
const isHtml = (path: string): boolean => /\.html?$/i.test(path);
const isMarkdown = (path: string): boolean => /\.(?:md|markdown)$/i.test(path);

function mediaUrl(shown: Preview, path = shown.path): string {
  const raw = treeUrl(shown.cid, "/raw", path);
  return shown.revision ? `${raw}&preview=${shown.revision}` : raw;
}

interface PreviewHandlers {
  /** Close this preview (its × button). */
  close(): void;
  /** Open another file from a relative Markdown link. */
  link(path: string): void;
  /** Take selection comments on text, sent with the file's path. */
  comments?: boolean;
}

export interface FilePreview {
  element: HTMLElement;
  open(path: string): Promise<void>;
  dispose(): void;
}

/** Create a preview of files from conversation `cid`. */
export function createFilePreview(
  cid: string,
  handlers: PreviewHandlers,
): FilePreview {
  const element: PreviewEl = document.createElement("div");
  element.className = "explorer-preview-host";
  if (handlers.comments) {
    installBoxComments(element);
    element.addEventListener("recurse:pdf-pages", () => {
      if (shown) syncComments(element, shown);
    });
  }
  let shown: Preview | null = null;
  let pending: Preview | null = null;
  const refresh = () => {
    if (shown) void preview.open(shown.path);
  };
  const repaint = () => {
    if (shown) renderPreview(element, shown, handlers, refresh);
  };
  let inView = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const inForeground = () => inView && !document.hidden && element.isConnected;
  const visible = () =>
    inForeground() && getComputedStyle(element).visibility === "visible";
  const selecting = () => {
    const selection = document.getSelection();
    return (
      selection &&
      !selection.isCollapsed &&
      element.contains(selection.anchorNode)
    );
  };
  const schedule = () => {
    clearTimeout(timer);
    if (
      !inForeground() ||
      pending ||
      shown?.kind !== "text" ||
      !isMarkdown(shown.path)
    )
      return;
    const { path, size = 0 } = shown;
    timer = setTimeout(
      () => {
        if (visible() && !pending && !selecting()) void open(path, true);
        else schedule();
      },
      Math.min(8000, Math.max(1000, size / 128)),
    );
  };
  const observer = new IntersectionObserver(([entry]) => {
    inView = !!entry?.isIntersecting;
    schedule();
  });
  observer.observe(element);
  document.addEventListener("visibilitychange", schedule);
  onExplorerChange(repaint);
  const preview: FilePreview = {
    element,
    open,
    dispose() {
      observer.disconnect();
      document.removeEventListener("visibilitychange", schedule);
      clearTimeout(timer);
      if (element._rs?.selId) dropComments(`${cid}\n${element._rs.selId}`);
      if (commentMount.current === element) commentMount.current = null;
      shown = pending = null;
      offExplorerChange(repaint);
      element._markdownAbort?.abort();
      element._explorerKey = undefined;
      releasePdfs(element);
      render(nothing, element);
    },
  };
  return preview;

  async function open(path: string, automatic = false) {
    const current: Preview = { cid, path, status: "loading" };
    pending = current;
    if (shown?.path !== path || shown.status === "loading") {
      element._htmlSource = false;
      shown = current;
      repaint();
    } else current.revision = ++previewRevision;
    try {
      const response = await backendFor(cid).api(treeUrl(cid, "/file", path), {
        cache: "no-store",
      });
      const body = (await response.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (pending !== current) return;
      if (!response.ok || !body)
        Object.assign(current, {
          status: "error",
          detail:
            typeof body?.detail === "string"
              ? body.detail
              : `Couldn’t open this file (${response.status}).`,
        });
      else
        Object.assign(current, {
          status: "ready",
          kind: body.kind,
          text: typeof body.text === "string" ? body.text : undefined,
          truncated: body.truncated === true,
          size: Number(body.size) || 0,
        });
    } catch {
      if (pending !== current) return;
      Object.assign(current, {
        status: "error",
        detail: "Couldn’t reach the server.",
      });
    }
    pending = null;
    if (
      !automatic ||
      (visible() &&
        !selecting() &&
        current.status === "ready" &&
        (current.text !== shown?.text ||
          current.size !== shown?.size ||
          current.kind !== shown?.kind))
    ) {
      shown = current;
      element._explorerKey = undefined;
      repaint();
    }
    schedule();
  }
}

let inline: { cid: string; preview: FilePreview } | null = null;
/** The inline preview's element, placed below the tree; null when closed. */
export function previewHost(): HTMLElement | null {
  return inline?.preview.element ?? null;
}

/** Whether a file from conversation `cid` is being previewed inline. */
export function previewShown(cid: string): boolean {
  return inline?.cid === cid;
}

/** Close the inline preview, or only one belonging to another conversation. */
export function closePreview(keepCid?: string): void {
  if (!inline || inline.cid === keepCid) return;
  treeFor(inline.cid).selected = "";
  inline.preview.dispose();
  inline = null;
  changed();
}

/** Preview `path` from conversation `cid` in place of the Explorer tree. */
export async function openPreview(cid: string, path: string): Promise<void> {
  treeFor(cid).selected = path;
  if (inline?.cid !== cid) {
    closePreview();
    inline = {
      cid,
      preview: createFilePreview(cid, {
        close: () => closePreview(),
        link: (next) => void openPreview(cid, next),
      }),
    };
  }
  changed();
  await inline.preview.open(path);
}

const icon = (svg: string) => unsafeHTML(svg);

function actionButton(
  label: string,
  svg: string,
  run: (event: Event) => void,
  extraClass = "",
): TemplateResult {
  return html`<button
    class=${`icon-btn explorer-action${extraClass ? ` ${extraClass}` : ""}`}
    type="button"
    title=${label}
    aria-label=${label}
    @click=${run}
  >
    ${icon(svg)}
  </button>`;
}

function markdown(
  shown: Preview,
  element: PreviewEl,
  handlers: PreviewHandlers,
): HTMLElement {
  const body = document.createElement("div");
  body.className = "files-markdown artifact-doc report-doc";
  element._markdownAbort?.abort();
  const controller = new AbortController();
  element._markdownAbort = controller;
  const resolve = (relative: string): string | null => {
    let path: string;
    try {
      path = decodeURIComponent(
        new URL(relative, `https://files.invalid/${shown.path}`).pathname,
      ).slice(1);
    } catch {
      return null;
    }
    return path || null;
  };
  renderDocumentMarkdown(body, shown.text ?? "", {
    title: baseName(shown.path),
    signal: controller.signal,
    resolveRelative: (relative) => {
      const path = resolve(relative);
      return path ? mediaUrl(shown, path) : null;
    },
    onImageOpen: (relative) => {
      const path = resolve(relative);
      if (path)
        viewImage(shown.cid, baseName(path), mediaUrl(shown, path), path);
    },
  });
  // Spec: Relative links to tree files open in this preview, not a download.
  body.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      "a[href]",
    );
    if (!link) return;
    const url = new URL(link.href, location.href);
    const path = url.searchParams.get("path");
    if (url.origin !== location.origin || !url.pathname.endsWith("/tree/raw"))
      return;
    if (!path) return;
    event.preventDefault();
    event.stopPropagation();
    handlers.link(path);
  });
  return body;
}

function htmlPage(shown: Preview): HTMLElement {
  const page = document.createElement("div");
  page.className = "explorer-html";
  page.append(...htmlEmbed(shown.text ?? "", baseName(shown.path)));
  return page;
}

function sourceCode(shown: Preview): HTMLElement {
  const pre = document.createElement("pre");
  pre.className = "report-doc";
  pre.textContent = shown.text ?? "";
  queueMicrotask(() => {
    if (pre.isConnected) highlightSource(pre, shown.path);
  });
  return pre;
}

function content(
  shown: Preview,
  element: PreviewEl,
  handlers: PreviewHandlers,
): unknown {
  if (shown.status === "loading")
    return html`<div class="files-preview-placeholder">Loading preview…</div>`;
  if (shown.status === "error")
    return html`<div class="files-preview-note" role="alert">
      ${shown.detail}
    </div>`;
  const raw = treeUrl(shown.cid, "/raw", shown.path);
  if (shown.kind === "image") {
    const img = html`<img
      class="files-image explorer-image"
      alt=${baseName(shown.path)}
      src=${mediaUrl(shown)}
      decoding="async"
      @load=${(event: Event) => {
        syncDraw();
        const image = event.target as HTMLImageElement;
        image
          .closest<HTMLElement>(".files-image-frame")
          ?.style.setProperty(
            "--image-aspect",
            String(image.naturalWidth / image.naturalHeight),
          );
        installImageZoom(image);
      }}
    />`;
    return keyed(
      `${shown.cid}\n${shown.path}\n${shown.revision ?? 0}`,
      html`<div class="image-zoom-viewport">
        <div class="files-image-frame report-doc report-box-frame">${img}</div>
      </div>`,
    );
  }
  if (shown.kind === "pdf") {
    const container = document.createElement("div");
    container.className = "files-pdf report-doc";
    mountPdf(container, mediaUrl(shown));
    return container;
  }
  if (shown.kind !== "text")
    return html`<div class="files-preview-note">
      No preview for this kind of file (${attachmentSize(shown.size ?? 0)}).
      <a href=${raw} download=${baseName(shown.path)}>Download</a>
    </div>`;
  return keyed(
    `${shown.cid}\n${shown.path}`,
    html`<div class="files-text-wrap">
      ${isMarkdown(shown.path)
        ? markdown(shown, element, handlers)
        : isHtml(shown.path) && !element._htmlSource
          ? htmlPage(shown)
          : guard([shown.text], () => sourceCode(shown))}
      ${shown.truncated
        ? html`<span class="files-preview-note"
            >Showing the first 1 MiB.
            <a href=${raw} download=${baseName(shown.path)}
              >Download the whole file</a
            ></span
          >`
        : nothing}
    </div>`,
  );
}

function renderPreview(
  element: PreviewEl,
  shown: Preview,
  handlers: PreviewHandlers,
  refresh: () => void,
): void {
  const key = JSON.stringify([
    shown.cid,
    shown.path,
    shown.status,
    shown.kind,
    shown.size,
    changeMarks(shown.cid, treeFor(shown.cid).prefix).get(shown.path)?.mark,
    element._htmlSource,
  ]);
  if (element._explorerKey === key) return;
  element._explorerKey = key;
  releasePdfs(element);
  const tree = treeFor(shown.cid);
  const mark = changeMarks(shown.cid, tree.prefix).get(shown.path);
  const raw = treeUrl(shown.cid, "/raw", shown.path);
  const folder = parentPath(shown.path);
  render(
    fileViewer({
      name: baseName(shown.path),
      path: shown.path,
      source: "Live file",
      meta: [
        shown.status === "ready" && shown.size !== undefined
          ? attachmentSize(shown.size)
          : "",
        folder ? `${folder}/` : "",
      ],
      actions: html`${isHtml(shown.path) && shown.kind === "text"
        ? html`<button
            class="explorer-action explorer-view-toggle"
            type="button"
            aria-pressed=${element._htmlSource ? "true" : "false"}
            @click=${() => {
              element._htmlSource = !element._htmlSource;
              renderPreview(element, shown, handlers, refresh);
            }}
          >
            ${element._htmlSource ? "Preview" : "Source"}
          </button>`
        : nothing}
      ${shown.kind === "image" && shown.status === "ready"
        ? actionButton(
            "Draw",
            PEN_ICON,
            (event) => drawOn(drawImage(event.currentTarget as Element)),
            "files-draw",
          )
        : nothing}
      ${mark
        ? actionButton("Show changes", CHANGES_ICON, () =>
            showChanges(mark.diffPath),
          )
        : nothing}
      ${actionButton("Refresh file", REFRESH_ICON, refresh)}
      ${actionButton("Copy path", COPY_ICON, () =>
        copyPath(absolutePath(tree, shown.path)),
      )}
      ${actionButton("Insert path into message", MESSAGE_ICON, () =>
        insertPath(shown.path),
      )}`,
      download: shown.status === "ready" ? { href: raw } : undefined,
      afterDownload: actionButton("Close preview", CLOSE_ICON, handlers.close),
      preview: content(shown, element, handlers),
      comments: !!handlers.comments,
    }),
    element,
  );
  if (handlers.comments) syncComments(element, shown);
  syncDraw();
}

// Spec: A dock tab's text takes selection comments like a Files preview:
// staged in its comment bar and sent to this conversation with the file path.
function syncComments(element: PreviewEl, shown: Preview): void {
  const text =
    shown.status === "ready" && !!element.querySelector(".report-doc");
  const id = `explorer:${shown.path}`;
  element._rs ??= {
    deleting: false,
    sending: false,
    sendFailed: false,
    sendSeq: 0,
    agentId: shown.cid,
    selId: null,
    contentInfo: null,
  };
  Object.assign(element._rs, {
    agentId: shown.cid,
    selId: text ? id : null,
    contentInfo: text
      ? {
          noun: "file",
          id,
          title: baseName(shown.path),
          version: String(shown.size ?? 0),
          path: absolutePath(treeFor(shown.cid), shown.path),
        }
      : null,
  });
  const pane = element as CommentPane;
  if (!text) {
    if (commentMount.current === pane) commentMount.current = null;
    return;
  }
  claimComments(pane);
  reanchor(pane, id);
  renderComments(pane);
}
