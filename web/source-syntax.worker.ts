// The source syntax worker: a separate bundle that tokenizes read-only source
// with Changes' highlighter, away from the page. Each request gets one reply
// with its id: bounded tokens whose text concatenates to the input, or none.
import { getLang, highlighter } from "@git-diff-view/core";
import type { SourceToken } from "./source-preview.js";

const MAX_SPANS = 4000;
const CLASS_NAME = /^[a-zA-Z_][\w-]*$/;

interface SyntaxNode {
  type: string;
  value?: string;
  properties?: { className?: unknown };
  children?: SyntaxNode[];
}

function syntax(text: string, name: string): SourceToken[] {
  const language = getLang(name);
  if (!highlighter.hasRegisteredCurrentLang(language)) return [];
  const tokens: SourceToken[] = [];
  let spans = 0;
  const visit = (node: SyntaxNode, inherited: string[][]): void => {
    const own = node.properties?.className;
    const classes = Array.isArray(own)
      ? own.filter(
          (value): value is string =>
            typeof value === "string" && CLASS_NAME.test(value),
        )
      : [];
    const scopes = classes.length ? [...inherited, classes] : inherited;
    if (node.type === "text" && node.value) {
      spans += scopes.length;
      if (tokens.length >= MAX_SPANS || spans > MAX_SPANS)
        throw Error("Source syntax exceeds the preview limit.");
      tokens.push({ text: node.value, scopes });
    }
    for (const child of node.children ?? []) visit(child, scopes);
  };
  visit(highlighter.getAST(text, name, language) as SyntaxNode, []);
  return tokens.some((token) => token.scopes.length) ? tokens : [];
}

onmessage = ({
  data,
}: MessageEvent<{ id: number; text: string; name: string }>) => {
  let tokens: SourceToken[] = [];
  try {
    tokens = syntax(data.text, data.name);
  } catch {
    // Over the limit or unparsable: the page keeps plain text.
  }
  postMessage({ id: data.id, tokens });
};
