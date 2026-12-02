// Highlight reply code after its text settles and comes near the viewport.
import { highlightSource } from "../source-preview.js";

const SETTLE_MS = 400;
const near = new WeakSet<Element>();
const observed = new Set<Element>();
const settling = new Map<Element, ReturnType<typeof setTimeout>>();
let observer: IntersectionObserver | undefined;

function highlight(code: Element): void {
  settling.delete(code);
  if (!code.isConnected) return;
  const lang = [...code.classList]
    .find((name) => name.startsWith("language-"))
    ?.slice("language-".length);
  if (lang) highlightSource(code, `snippet.${lang}`);
}

function settle(code: Element): void {
  clearTimeout(settling.get(code));
  settling.set(
    code,
    setTimeout(() => highlight(code), SETTLE_MS),
  );
}

/** Queue language-tagged reply blocks when they enter the reading area. */
export function highlightCodeIn(root: ParentNode): void {
  observer ??= new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        observer!.unobserve(target);
        observed.delete(target);
        near.add(target);
        settle(target);
      }
    },
    { rootMargin: "600px 0px" },
  );
  for (const code of observed) {
    if (code.isConnected) continue;
    observer.unobserve(code);
    observed.delete(code);
  }
  for (const [code, timer] of settling) {
    if (code.isConnected) continue;
    clearTimeout(timer);
    settling.delete(code);
  }
  for (const code of root.querySelectorAll(
    ".msg.assistant .code-wrap > pre > code[class*='language-']:not(.language-mermaid)",
  )) {
    if (near.has(code)) settle(code);
    else if (!observed.has(code)) {
      observed.add(code);
      observer.observe(code);
    }
  }
}
