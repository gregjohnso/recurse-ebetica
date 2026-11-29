// The shared file viewer. Each source supplies its own preview and controls.
import { html, nothing, type TemplateResult } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { FILE_DOWNLOAD_ICON } from "./icons.js";

interface FileView {
  name: string;
  source: "Live file" | "Published copy" | "Uploaded";
  meta: string[];
  path?: string;
  key?: string;
  actions?: unknown;
  download?: { href: string; size?: number };
  afterDownload?: unknown;
  note?: unknown;
  preview: unknown;
  comments: boolean;
}

export function fileViewer(view: FileView): TemplateResult {
  const title = view.path ?? view.name;
  const meta = [view.source, ...view.meta].filter(Boolean).join(" · ");
  return html`<div class="explorer-preview">
    <div class="explorer-preview-head">
      <div class="explorer-preview-bar">
        <span class="explorer-preview-name" title=${title}>${view.name}</span>
        ${view.actions ?? nothing}
        ${view.download
          ? html`<a
              class="icon-btn explorer-action"
              href=${view.download.href}
              download=${view.name}
              data-bytes=${view.download.size ?? nothing}
              aria-label="Download"
              title="Download"
              >${unsafeHTML(FILE_DOWNLOAD_ICON)}</a
            >`
          : nothing}
        ${view.afterDownload ?? nothing}
      </div>
      <div class="explorer-preview-meta" title=${meta}>
        <span class="files-meta">${meta}</span>
      </div>
    </div>
    ${view.note ?? nothing}
    <article
      class="files-detail"
      aria-label=${view.name}
      data-file-key=${view.key ?? nothing}
    >
      ${view.preview}
    </article>
    ${view.comments
      ? html`<div class="report-comments"></div>
          <div class="report-bar"></div>`
      : nothing}
  </div>`;
}
