// An attachment's controls, preview, and comments in the shared file viewer.
// The Files pane and dock tabs read attachments through the Files store.
import { html, nothing, type TemplateResult } from "lit";
import { keyed } from "lit/directives/keyed.js";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import {
  FILE_DELETE_ICON,
  FILE_DOWNLOAD_ICON,
  JUMP_ICON as JUMP,
  MORE_ICON,
  PEN_ICON,
} from "../icons.js";
import { backendFor } from "../backends/backend.js";
import { attachmentSize, workspaceRawHref } from "../agent-attachments.js";
import { absolutePath, loadListing, treeFor } from "../explorer/state.js";
import { jumpToFile, jumpToMessage } from "../conversation/navigation.js";
import { canDraw, drawOn } from "../image-preview/drawing.js";
import { installImageZoom } from "../image-preview/zoom.js";
import { commentMount, type CommentPane } from "../artifacts/artifact-state.js";
import { renderComments } from "../artifacts/comment-bar.js";
import {
  claimComments,
  reanchor,
  syncSelectionDraft,
} from "../artifacts/selection-comments.js";
import { renderDocumentMarkdown } from "../document-markdown.js";
import { fileViewer } from "../file-viewer.js";
import { diffPending, diffPreview, isDiff } from "./diff-preview.js";
import {
  fileKindLabel,
  rendersAsMarkdown,
  versionGroups,
  type FilePreviewState,
  type SessionFile,
} from "./model.js";

/** An element showing a detail view: it owns the Markdown and comments. */
export interface DetailHost extends HTMLElement {
  _markdownAbort?: AbortController;
  _rs?: CommentPane["_rs"];
}

/** A conversation's loaded Files listing, as the Files pane holds it. */
export interface FilesListing {
  files: SessionFile[];
  complete: boolean;
  error: string | null;
  failedDeletion: SessionFile | null;
}

/** What detail views read and do through the Files pane's cache. */
export interface FilesStore {
  listing(cid: string): FilesListing;
  /** Load the listing's next page, retrying after an error. */
  loadMore(cid: string): void;
  preview(cid: string, key: string): FilePreviewState | undefined;
  loadPreview(cid: string, file: SessionFile): void;
  reloadPreview(cid: string, key: string): void;
  openImage(cid: string, file: SessionFile): void;
  /** Confirm and delete `file`; true once it is deleted. */
  deleteFile(cid: string, file: SessionFile): Promise<boolean>;
  /** Repaint every Files view. */
  repaint(): void;
}

let store: FilesStore | null = null;
/** Called once by the Files pane. */
export function provideFilesStore(files: FilesStore): void {
  store = files;
}
export function filesStore(): FilesStore {
  return store!;
}

/** Viewer-only images by URL (Explorer files): no stored copy or comments. */
export const urlImages = new WeakMap<SessionFile, string>();

export function downloadHref(cid: string, file: SessionFile): string | null {
  const url = urlImages.get(file);
  if (url) return url;
  if (file.workspace_path) return workspaceRawHref(cid, file.workspace_path);
  if (!file.id || file.unavailable) return null;
  return backendFor(cid).url(
    `/api/conversations/${encodeURIComponent(cid)}/attachments/${encodeURIComponent(file.id)}`,
  );
}

export function imageHref(cid: string, file: SessionFile): string | null {
  const url = urlImages.get(file);
  if (url) return url;
  if (file.workspace_path)
    return file.preview === "image"
      ? workspaceRawHref(cid, file.workspace_path)
      : null;
  const base = downloadHref(cid, file);
  if (!base || file.preview !== "image") return null;
  // Invariant: The bytes route forces octet-stream + nosniff (never renders);
  // raster display goes through the inline-only preview capability.
  return `${base}/preview`;
}

function mediaHref(cid: string, file: SessionFile): string | null {
  const base = downloadHref(cid, file);
  if (!base || (file.preview !== "audio" && file.preview !== "video"))
    return null;
  return `${base}/preview`;
}

export function textPreviewHref(cid: string, file: SessionFile): string | null {
  if (!file.id || file.preview !== "text" || file.unavailable) return null;
  return backendFor(cid).url(
    `/api/conversations/${encodeURIComponent(cid)}/files/${file.storage}/${encodeURIComponent(file.id)}/preview`,
  );
}

/** The detail image a Draw button inside `from`'s view draws on. */
export function drawImage(from: Element | null): HTMLImageElement | null {
  return (
    from
      ?.closest(
        ".pane-col, .image-popout-body, .files-tab, .explorer-preview-host",
      )
      ?.querySelector<HTMLImageElement>(".files-detail img, .explorer-image") ??
    null
  );
}

/** Enable each shown Draw button once its image can be drawn on. */
export function syncDraw(): void {
  for (const draw of document.querySelectorAll(".files-draw"))
    if (canDraw(drawImage(draw))) draw.removeAttribute("aria-disabled");
    else draw.setAttribute("aria-disabled", "true");
}
document.addEventListener("recurse:attachment-availability", syncDraw);

/** A file's preview; `host` asks for the detail view's full-size one. */
export function previewTemplate(
  cid: string,
  file: SessionFile,
  host?: DetailHost,
): unknown {
  const image = imageHref(cid, file);
  const preview = store?.preview(cid, file.key);
  if (image) {
    // Invariant: The list shows the thread-sized thumbnail; detail views load
    // the original, which box comments, crops and drawing measure.
    const img = html`<img
      class="files-image"
      alt=${file.name}
      src=${host ? image : image.replace(/\/preview$/, "/thumbnail")}
      loading=${host ? "eager" : "lazy"}
      decoding="async"
      @load=${(event: Event) => {
        syncDraw();
        if (host) {
          const image = event.target as HTMLImageElement;
          image
            .closest<HTMLElement>(".files-image-frame")
            ?.style.setProperty(
              "--image-aspect",
              String(image.naturalWidth / image.naturalHeight),
            );
          installImageZoom(image);
        }
      }}
    />`;
    // Invariant: Box marks are appended beside the image, so another file gets
    // a fresh frame instead of inheriting them.
    return host
      ? keyed(
          file.key,
          html`<div class="image-zoom-viewport">
            <div class="files-image-frame report-doc report-box-frame">
              ${img}
            </div>
          </div>`,
        )
      : img;
  }
  const media = mediaHref(cid, file);
  if (media)
    return file.preview === "audio"
      ? html`<audio
          class="files-media"
          controls
          preload="metadata"
          src=${media}
          aria-label=${file.name}
        ></audio>`
      : html`<video
          class="files-media"
          controls
          playsinline
          preload="metadata"
          src=${media}
          aria-label=${file.name}
        ></video>`;
  const pdf = file.preview === "pdf" ? downloadHref(cid, file) : null;
  if (pdf)
    return html`<div class="files-pdf report-doc" data-files-pdf=${pdf}></div>`;
  if (file.preview !== "text")
    return html`<div class="files-preview-note">
      No preview for this kind of file. Download it to open it.
    </div>`;
  if (preview?.status === "evicted")
    return html`<button
      class="files-preview-placeholder"
      type="button"
      @click=${() => store?.reloadPreview(cid, file.key)}
    >
      Reload preview
    </button>`;
  if (!textPreviewHref(cid, file))
    return html`<div class="files-preview-note">
      Preview available after the queued message appears.
    </div>`;
  // Invariant: Comment marks rewrite the preview's text nodes, so another
  // file gets fresh DOM rather than Lit updating those nodes in place.
  if (preview?.status === "ready")
    return keyed(
      file.key,
      html`<div class="files-text-wrap">
        ${isDiff(file, preview.text ?? "")
          ? diffPreview(preview)
          : rendersAsMarkdown(file)
            ? markdownPreview(
                cid,
                file,
                preview.text ?? "",
                preview.relatedFiles,
                host,
              )
            : html`<pre class="report-doc">${preview.text}</pre>`}
        ${preview.truncated
          ? html`<span class="files-preview-note">Preview truncated.</span>`
          : nothing}
      </div>`,
    );
  if (preview?.status === "missing")
    return html`<div class="files-preview-note">Preview unavailable.</div>`;
  return html`<div
    class="files-preview-placeholder"
    data-files-text=${file.key}
    aria-label=${`Text preview for ${file.name}`}
  >
    ${preview?.status === "loading"
      ? "Loading preview…"
      : "Preview loads when visible."}
  </div>`;
}

function versionLabel(file: SessionFile, number: number, latest: boolean) {
  const when = file.created_at
    ? new Date(file.created_at * 1000).toLocaleString([], {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : "";
  return [`Version ${number}`, when, latest ? "latest" : ""]
    .filter(Boolean)
    .join(" · ");
}

// The version menu: picking one shows that version in place.
function versionMenu(
  file: SessionFile,
  versions: SessionFile[],
  pick: (key: string) => void,
) {
  if (versions.length < 2) return nothing;
  return html`<div class="files-versions">
    <select
      aria-label="Version"
      @change=${(event: Event) => {
        const select = event.currentTarget as HTMLSelectElement;
        pick(select.value);
        if (select.isConnected) select.focus();
      }}
    >
      ${versions.map(
        (version, index) =>
          html`<option
            value=${version.key}
            .selected=${version.key === file.key}
          >
            ${versionLabel(version, versions.length - index, index === 0)}
          </option>`,
      )}
    </select>
  </div>`;
}

const JUMP_ICON = unsafeHTML(JUMP);
export const DOWNLOAD_ICON = unsafeHTML(FILE_DOWNLOAD_ICON);
export const DRAW_ICON = unsafeHTML(PEN_ICON);
const TRASH_ICON = unsafeHTML(FILE_DELETE_ICON);

function markdownPreview(
  cid: string,
  file: SessionFile,
  text: string,
  relatedFiles?: Record<string, string>,
  host?: DetailHost,
): HTMLElement {
  const body = document.createElement("div");
  body.className = "files-markdown artifact-doc report-doc";
  const controller = new AbortController();
  if (host) host._markdownAbort = controller;
  const listed = () => store?.listing(cid).files ?? [];
  const openImage = (image: SessionFile) => store?.openImage(cid, image);
  const sibling = (path: string): SessionFile | undefined => {
    let name: string;
    try {
      name = decodeURIComponent(
        new URL(
          path,
          new URL(file.name, "https://files.invalid/"),
        ).pathname.slice(1),
      );
    } catch {
      return undefined;
    }
    return versionGroups(listed()).find(
      (group) => group[0]!.name === name,
    )?.[0];
  };
  renderDocumentMarkdown(body, text, {
    title: file.name,
    signal: controller.signal,
    onImageOpen: (path) => {
      if (relatedFiles === undefined) {
        const found = sibling(path);
        if (found) openImage(found);
        return;
      }
      const id = Object.hasOwn(relatedFiles, path) ? relatedFiles[path] : null;
      if (!id) return;
      openImage(
        listed().find((candidate) => candidate.id === id) ?? {
          key: `published:${id}`,
          storage: "published",
          id,
          name: path.split("/").pop() || path,
          size: 0,
          media_type: "image/*",
          preview: "image",
          references: 0,
          sources: [],
        },
      );
    },
    resolveRelative: (path, image) => {
      if (relatedFiles !== undefined) {
        const id = Object.hasOwn(relatedFiles, path)
          ? relatedFiles[path]
          : null;
        if (!id) return null;
        const url = backendFor(cid).url(
          `/api/conversations/${encodeURIComponent(cid)}/attachments/${encodeURIComponent(id)}`,
        );
        return image ? `${url}/thumbnail` : url;
      }
      const found = sibling(path);
      return found
        ? image
          ? (imageHref(cid, found)?.replace(/\/preview$/, "/thumbnail") ?? null)
          : downloadHref(cid, found)
        : null;
    },
  });
  return body;
}

export function unavailableLabel(file: SessionFile): string | null {
  return file.unavailable === "copied"
    ? "Unavailable in copied conversation"
    : file.unavailable
      ? "File unavailable"
      : null;
}

export function metaLine(file: SessionFile, extra: string[]): string {
  return [
    file.media_type || "application/octet-stream",
    file.size > 0 ? attachmentSize(file.size) : "",
    fileKindLabel(file.storage, !!file.workspace_path),
    ...extra,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** An icon button; `size` is `lg` or an Explorer tab's `explorer-action`. */
export function iconButton(
  label: string,
  glyph: unknown,
  onClick: (event: Event) => void,
  extraClass = "",
  disabled = false,
  size = "lg",
): TemplateResult {
  return html`<button
    class=${`icon-btn ${size} ${extraClass}`}
    type="button"
    aria-label=${label}
    title=${label}
    aria-disabled=${disabled ? "true" : nothing}
    @click=${(event: Event) => disabled || onClick(event)}
  >
    ${glyph}
  </button>`;
}

// Jump to the file's first source message, or find one when none is known.
async function jumpToSource(cid: string, file: SessionFile, event: Event) {
  const source = file.sources.find((candidate) => candidate.offset !== null);
  if (source) return void jumpToMessage(cid, source.offset!, source.message_id);
  const button = event.currentTarget as HTMLButtonElement;
  const status = button.parentElement!.querySelector(".files-jump-status")!;
  button.disabled = true;
  status.textContent = "Finding message…";
  try {
    status.textContent = (await jumpToFile(cid, file.id!))
      ? ""
      : "Message unavailable";
  } catch {
    status.textContent = "Couldn’t find message";
  } finally {
    button.disabled = false;
  }
}

/** How a detail header's controls act on the view showing it. */
export interface HeaderActions {
  /** Show version `key` instead. */
  pick(key: string): void;
  /** After Delete removed the file. */
  deleted?(): void;
}

// The version menu behind a File options button; none for a single version.
function versionOptions(
  file: SessionFile,
  versions: SessionFile[],
  pick: (key: string) => void,
) {
  if (versions.length < 2) return nothing;
  return html`<details class="pane-powerbar-overflow">
    <summary aria-label="File options" title="File options">
      ${unsafeHTML(MORE_ICON)}
    </summary>
    <div class="menu form pane-powerbar-menu">
      ${versionMenu(file, versions, pick)}
    </div>
  </details>`;
}

const references = (file: SessionFile): string =>
  file.references > 1 ? `${file.references} references` : "";

/** Show a conversation attachment in the common file viewer. */
export function attachmentViewer(
  cid: string,
  file: SessionFile,
  host: DetailHost,
  versions: SessionFile[],
  actions: HeaderActions,
  note?: unknown,
): TemplateResult {
  const unavailable = unavailableLabel(file);
  const href = downloadHref(cid, file);
  const jump =
    file.sources.some((source) => source.offset !== null) ||
    (!file.sources.length && file.id && !unavailable);
  const button = (
    label: string,
    glyph: unknown,
    onClick: (event: Event) => void,
    extraClass = "",
  ) => iconButton(label, glyph, onClick, extraClass, false, "explorer-action");
  const version =
    versions.length > 1
      ? `Version ${versions.length - versions.indexOf(file)} of ${versions.length}`
      : "";
  return fileViewer({
    name: file.name,
    key: file.key,
    source: fileKindLabel(file.storage, !!file.workspace_path),
    meta: [
      file.size > 0 ? attachmentSize(file.size) : "",
      version,
      references(file),
      file.media_type || "application/octet-stream",
    ],
    actions: html`${versionOptions(file, versions, actions.pick)}
      <span class="files-jump-status" role="status"></span>
      ${imageHref(cid, file) && !unavailable
        ? button(
            "Draw",
            DRAW_ICON,
            (event) => drawOn(drawImage(event.currentTarget as Element)),
            "files-draw",
          )
        : nothing}
      ${jump
        ? button("Jump to message", JUMP_ICON, (event) =>
            jumpToSource(cid, file, event),
          )
        : nothing}`,
    download: href ? { href, size: file.size } : undefined,
    afterDownload: href
      ? button("Delete", TRASH_ICON, async () => {
          if (await store?.deleteFile(cid, file)) actions.deleted?.();
        })
      : nothing,
    note,
    preview: unavailable
      ? html`<div class="files-unavailable" role="status">${unavailable}</div>`
      : previewTemplate(cid, file, host),
    comments: true,
  });
}

// Spec: A shown text preview takes selection comments exactly like an Artifact
// version: staged in the comment bar, submitted to this conversation.
export function syncComments(
  element: DetailHost,
  cid: string,
  file: SessionFile | null,
) {
  syncSelectionDraft();
  const pending = file && diffPending(store?.preview(cid, file.key));
  if (pending) void pending.then(() => store?.repaint());
  const workspacePath = file?.workspace_path ?? null;
  const selId = workspacePath
    ? `explorer:${workspacePath}`
    : (file?.id ?? null);
  const doc = selId && element.querySelector(".report-doc") ? file : null;
  if (doc && workspacePath) {
    const tree = treeFor(cid);
    if (!tree.listings.has("")) void loadListing(tree, "");
  }
  // Invariant: Mutated in place: an in-flight send clears the flags on the
  // object it started with.
  element._rs ??= {
    deleting: false,
    sending: false,
    sendFailed: false,
    sendSeq: 0,
    agentId: cid,
    selId: null,
    contentInfo: null,
  };
  Object.assign(element._rs, {
    agentId: cid,
    selId: doc ? selId : null,
    contentInfo: doc
      ? {
          noun: "file",
          id: selId!,
          title: doc.name,
          version: doc.key,
          ...(workspacePath
            ? { path: absolutePath(treeFor(cid), workspacePath) }
            : {}),
        }
      : null,
  });
  const pane = element as CommentPane;
  if (!doc) {
    if (commentMount.current === pane) commentMount.current = null;
    return;
  }
  claimComments(pane);
  reanchor(pane, selId!);
  renderComments(pane);
}
