// Read-only source viewers paint text first, then add bounded syntax tokens
// from one shared worker (syntax-worker.ts) using Changes' highlighter. DOM
// construction never parses HTML, and tokens apply only when they concatenate
// to the element's current text. Comment marks are kept; a native selection or
// an open selection-comment draft defers decoration until it ends.
// Invariant: the caller owns the element's text (textContent, not a Lit text
// binding), since decoration replaces its text nodes with token spans.

export interface SourceToken {
  text: string;
  scopes: string[][];
}
interface Preview {
  text: string;
  name: string;
  request?: number;
  tokens?: SourceToken[];
  applied?: boolean;
}
type Reply = (tokens: SourceToken[] | undefined) => void;

const MAX_CHARACTERS = 64 * 1024;
const MAX_LINES = 2000;
const STALL_MS = 5000;
const COMMENT_DRAFT = ".report-comment-popover:not([hidden])";

const previews = new WeakMap<Element, Preview>();
const pending = new Map<Element, string>();
// One shared worker; a crash or stall replaces it and fails pending work.
let worker: Worker | undefined;
let nextRequest = 0;
const replies = new Map<
  number,
  { reply: Reply; timer: ReturnType<typeof setTimeout> }
>();

function resumePending(): void {
  for (const [element, name] of Array.from(pending)) {
    pending.delete(element);
    if (element.isConnected) highlightSource(element, name);
  }
}
document.addEventListener("selectionchange", resumePending);
document.addEventListener("click", resumePending);

function answer(id: number, tokens: SourceToken[] | undefined): void {
  const request = replies.get(id);
  if (!request) return;
  replies.delete(id);
  clearTimeout(request.timer);
  request.reply(tokens);
}
function restart(): void {
  worker?.terminate();
  worker = undefined;
  for (const id of replies.keys()) answer(id, undefined);
}
function cancel(id: number | undefined): void {
  if (id === undefined) return;
  clearTimeout(replies.get(id)?.timer);
  replies.delete(id);
}
function tokenize(text: string, name: string, reply: Reply): number {
  if (!worker) {
    const version = encodeURIComponent(document.body.dataset.version ?? "");
    worker = new Worker(`/static/syntax-worker.js?v=${version}`, {
      type: "module",
    });
    worker.onerror = restart;
    worker.onmessage = (
      event: MessageEvent<{ id?: number; tokens?: SourceToken[] }>,
    ) => answer(event.data.id ?? -1, event.data.tokens);
  }
  const id = nextRequest++;
  replies.set(id, { reply, timer: setTimeout(restart, STALL_MS) });
  worker.postMessage({ id, text, name });
  return id;
}

function decorate(element: Element, tokens: SourceToken[]): void {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  let index = 0;
  let offset = 0;
  for (const node of nodes) {
    const fragment = document.createDocumentFragment();
    let start = 0;
    while (start < node.length && index < tokens.length) {
      const token = tokens[index]!;
      const length = Math.min(node.length - start, token.text.length - offset);
      const text = node.data.slice(start, start + length);
      let parent: ParentNode = fragment;
      for (const classes of token.scopes) {
        const span = document.createElement("span");
        span.classList.add("source-token", ...classes);
        parent.append(span);
        parent = span;
      }
      parent.append(text);
      start += length;
      offset += length;
      if (offset === token.text.length) {
        index++;
        offset = 0;
      }
    }
    node.replaceWith(fragment);
  }
}

function addStylesheet(): void {
  if (document.getElementById("source-preview-css")) return;
  const stylesheet = document.createElement("link");
  stylesheet.id = "source-preview-css";
  stylesheet.rel = "stylesheet";
  stylesheet.href = "/static/source-preview.css";
  document.head.append(stylesheet);
}

/** Add syntax without changing text, comment anchors or a native selection. */
export function highlightSource(element: Element, name: string): void {
  const text = element.textContent ?? "";
  let preview = previews.get(element);
  const selection = document.getSelection();
  if (
    document.querySelector(COMMENT_DRAFT) ||
    (selection &&
      !selection.isCollapsed &&
      selection.containsNode(element, true))
  ) {
    pending.set(element, name);
    return;
  }
  pending.delete(element);
  if (preview?.text === text && preview.name === name) {
    if (preview.applied || !preview.tokens) return;
    decorate(element, preview.tokens);
    element.setAttribute("data-source-syntax", "highlighted");
    preview.applied = true;
    return;
  }
  cancel(preview?.request);
  for (const span of element.querySelectorAll(".source-token"))
    span.replaceWith(...span.childNodes);
  preview = { text, name };
  previews.set(element, preview);
  element.setAttribute("data-source-syntax", "plain");
  if (
    !text ||
    text.length > MAX_CHARACTERS ||
    text.split("\n").length > MAX_LINES
  )
    return;
  element.classList.add("source-syntax");
  addStylesheet();
  element.setAttribute("data-source-syntax", "loading");
  const current = preview;
  current.request = tokenize(text, name, (tokens) => {
    current.request = undefined;
    if (previews.get(element) !== current) return;
    element.setAttribute("data-source-syntax", "plain");
    if (
      !element.isConnected ||
      !tokens?.length ||
      tokens.map((token) => token.text).join("") !== text
    )
      return;
    current.tokens = tokens;
    highlightSource(element, name);
  });
}
