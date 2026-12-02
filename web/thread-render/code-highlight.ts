// Highlight visible reply code after its text settles. A changed reply chunk
// renders a new code element, so each node only needs one highlight request.
import { highlightSource } from "../source-preview.js";

const SETTLE_MS = 400;
const scheduled = new WeakSet<Element>();
const observed = new Set<Element>();
let observer: IntersectionObserver | undefined;

function highlight(code: Element): void {
  if (!code.isConnected) {
    scheduled.delete(code);
    return;
  }
  const lang = [...code.classList]
    .find((name) => name.startsWith("language-"))
    ?.slice("language-".length);
  if (lang) highlightSource(code, `snippet.${lang}`);
}

/** Queue language-tagged reply blocks when they enter the viewport. */
export function highlightCodeIn(root: ParentNode): void {
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting || !observed.delete(target)) continue;
      observer!.unobserve(target);
      setTimeout(() => highlight(target), SETTLE_MS);
    }
  });
  for (const code of observed) {
    if (code.isConnected) continue;
    observer.unobserve(code);
    observed.delete(code);
    scheduled.delete(code);
  }
  for (const code of root.querySelectorAll(
    ".msg.assistant .code-wrap > pre > code[class*='language-']:not(.language-mermaid)",
  )) {
    if (scheduled.has(code)) continue;
    scheduled.add(code);
    observed.add(code);
    observer.observe(code);
  }
}
