// Rendering + formatting helpers shared across the message pane, sidebar, and
// composer. `marked` and `DOMPurify` are bundled from npm (pinned in bun.lock),
// not pulled from a CDN — the whole app ships as one hash-locked bundle.
import { marked } from "marked";
import DOMPurify from "dompurify";
import { mathExtension } from "./math.js";
export { PERSON_ICON } from "./icons.js";
import { parseMessageMarkdown } from "./util/message-markdown.js";
import { strikethrough } from "./util/strikethrough.js";

marked.setOptions({ gfm: true });
marked.use(mathExtension, strikethrough);
function wrapMarkdownTables(fragment: DocumentFragment): void {
  for (const table of fragment.querySelectorAll("table")) {
    const longColumns = new Set<number>();
    let hasSpans = false;
    for (const row of table.rows)
      for (const cell of row.cells) {
        hasSpans ||= cell.colSpan !== 1 || cell.rowSpan !== 1;
        if ((cell.textContent ?? "").trim().length > 24) {
          longColumns.add(cell.cellIndex);
          cell.classList.add("table-wrap-text");
        }
      }
    if (!hasSpans && longColumns.size)
      for (const row of table.rows)
        for (const cell of row.cells)
          if (longColumns.has(cell.cellIndex))
            cell.classList.add("table-wrap-text");
    const wrapper = document.createElement("div");
    wrapper.className = "table-scroll";
    table.before(wrapper);
    wrapper.append(table);
  }
}
function sanitizedFragment(t: string, message: boolean): DocumentFragment {
  const html = message
    ? parseMessageMarkdown(t || "")
    : (marked.parse(t || "", { async: false }) as string);
  const fragment = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
  wrapMarkdownTables(fragment);
  return fragment;
}
export const md = (t: string, message = false): string => {
  const container = document.createElement("div");
  container.append(sanitizedFragment(t, message));
  return container.innerHTML;
};
/** Keep the sanitizer's inert parsed tree for reply policy. */
export const messageMarkdownFragment = (t: string): DocumentFragment =>
  sanitizedFragment(t, true);

// The subagent count as badge text; "" when there are none.
export const kidsBadge = (n: number): string => (n > 0 ? String(n) : "");

export function relTime(ts: number): string {
  const s = Math.max(0, Date.now() / 1000 - ts);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}

// compact interval label from seconds: "30m", "2h", "1d", else "45s"
export function fmtEvery(secs: number | null | undefined): string {
  secs = Math.round(secs || 0);
  for (const [u, d] of [
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
  ] as const)
    if (secs >= d && secs % d === 0) return secs / d + u;
  return secs + "s";
}
