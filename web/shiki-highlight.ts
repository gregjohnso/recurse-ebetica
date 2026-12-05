// TextMate syntax tokenization inside the preview worker via Shiki's JS engine
// (no WASM). Languages load lazily on demand, including fenced code languages
// embedded inside Markdown files. Token scopes map to theme CSS classes.
import type {
  HighlighterCore,
  LanguageRegistration,
  ThemeRegistration,
} from "shiki/core";
import type { SourceToken } from "./source-preview.js";

const COLOR_TO_CLASS: Record<string, string> = {
  "#010001": "tok-heading",
  "#010002": "tok-heading-punct",
  "#010003": "tok-bold",
  "#010004": "tok-italic",
  "#010005": "tok-strike",
  "#010006": "tok-code",
  "#010007": "tok-punct",
  "#010008": "tok-lang",
  "#010009": "tok-link-title",
  "#01000A": "tok-link",
  "#01000B": "tok-quote",
  "#01000C": "tok-bullet",
  "#01000D": "tok-sep",
  "#020001": "tok-comment",
  "#020002": "tok-keyword",
  "#020003": "tok-string",
  "#020004": "tok-number",
  "#020005": "tok-fn",
  "#020006": "tok-type",
  "#020007": "tok-tag",
  "#020008": "tok-meta",
  "#020009": "tok-deletion",
  "#02000A": "tok-addition",
};

const TEXTMATE_THEME: ThemeRegistration = {
  name: "recurse-tokens",
  type: "dark",
  colors: { "editor.foreground": "#000001" },
  tokenColors: [
    {
      scope: ["markup.heading", "entity.name.section.markdown"],
      settings: { foreground: "#010001" },
    },
    {
      scope: ["punctuation.definition.heading.markdown"],
      settings: { foreground: "#010002" },
    },
    { scope: ["markup.bold"], settings: { foreground: "#010003" } },
    { scope: ["markup.italic"], settings: { foreground: "#010004" } },
    { scope: ["markup.strikethrough"], settings: { foreground: "#010005" } },
    {
      scope: [
        "markup.inline.raw",
        "markup.raw.inline",
        "markup.fenced_code.block.markdown",
        "markup.raw.block.markdown",
      ],
      settings: { foreground: "#010006" },
    },
    {
      scope: ["meta.embedded.block"],
      settings: { foreground: "#000001" },
    },
    {
      scope: [
        "punctuation.definition.markdown",
        "punctuation.definition.bold",
        "punctuation.definition.italic",
        "punctuation.definition.strikethrough",
        "punctuation.definition.raw",
        "punctuation.definition.string.begin.markdown",
        "punctuation.definition.string.end.markdown",
        "punctuation.definition.metadata.markdown",
        "punctuation.definition.quote.begin.markdown",
        "punctuation.definition.constant.markdown",
      ],
      settings: { foreground: "#010007" },
    },
    {
      scope: ["fenced_code.block.language.markdown"],
      settings: { foreground: "#010008" },
    },
    {
      scope: [
        "string.other.link.title.markdown",
        "string.other.link.description.markdown",
      ],
      settings: { foreground: "#010009" },
    },
    {
      scope: [
        "markup.underline.link.markdown",
        "markup.underline.link.image.markdown",
      ],
      settings: { foreground: "#01000A" },
    },
    {
      scope: ["markup.quote.markdown"],
      settings: { foreground: "#01000B" },
    },
    {
      scope: ["punctuation.definition.list.begin.markdown"],
      settings: { foreground: "#01000C" },
    },
    {
      scope: [
        "meta.separator.markdown",
        "punctuation.separator.table.markdown",
      ],
      settings: { foreground: "#01000D" },
    },
    {
      scope: ["comment", "punctuation.definition.comment"],
      settings: { foreground: "#020001" },
    },
    {
      scope: [
        "keyword",
        "storage.type",
        "storage.modifier",
        "keyword.operator.expression",
        "keyword.operator.new",
      ],
      settings: { foreground: "#020002" },
    },
    {
      scope: ["string", "string.quoted", "string.template", "string.regexp"],
      settings: { foreground: "#020003" },
    },
    {
      scope: [
        "constant.numeric",
        "constant.language",
        "constant.character.escape",
      ],
      settings: { foreground: "#020004" },
    },
    {
      scope: [
        "entity.name.function",
        "support.function",
        "meta.function-call.generic",
      ],
      settings: { foreground: "#020005" },
    },
    {
      scope: [
        "entity.name.type",
        "entity.name.class",
        "support.type",
        "support.class",
        "entity.other.inherited-class",
      ],
      settings: { foreground: "#020006" },
    },
    {
      scope: [
        "entity.name.tag",
        "entity.other.attribute-name",
        "support.type.property-name",
        "variable.other.property",
        "entity.other.attribute-name.class.css",
        "entity.other.attribute-name.id.css",
      ],
      settings: { foreground: "#020007" },
    },
    {
      scope: [
        "meta.decorator",
        "meta.preprocessor",
        "punctuation.definition.tag",
      ],
      settings: { foreground: "#020008" },
    },
    { scope: ["markup.deleted"], settings: { foreground: "#020009" } },
    { scope: ["markup.inserted"], settings: { foreground: "#02000A" } },
  ],
};

type LangModule = { default: LanguageRegistration[] };
type LangLoader = () => Promise<LangModule>;

const LANG_LOADERS: Record<string, LangLoader> = {
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  bash: () => import("shiki/langs/bash.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  latex: () => import("shiki/langs/latex.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  makefile: () => import("shiki/langs/makefile.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
};

const ALIASES: Record<string, string> = {
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  py: "python",
  pyi: "python",
  python: "python",
  python3: "python",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  shell: "bash",
  shellscript: "bash",
  console: "bash",
  json: "json",
  jsonc: "json",
  jsonl: "json",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  svg: "xml",
  xml: "xml",
  rs: "rust",
  rust: "rust",
  go: "go",
  golang: "go",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  "c++": "cpp",
  diff: "diff",
  patch: "diff",
  tex: "latex",
  latex: "latex",
  r: "r",
  java: "java",
  rb: "ruby",
  ruby: "ruby",
  mk: "makefile",
  makefile: "makefile",
  dockerfile: "dockerfile",
};

const FENCE_LANG_RE = /^[ \t]*(?:`{3,}|~{3,})\s*([a-zA-Z0-9_+-]+)/gm;
const MAX_TOKENS = 40_000;

let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadedLangs = new Set<string>();

function resolveLang(name: string): string | undefined {
  const base = name.split("/").pop()?.toLowerCase() ?? "";
  if (base === "makefile" || base === "dockerfile") return base;
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1) : base;
  return ALIASES[ext];
}

async function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] =
        await Promise.all([
          import("shiki/core"),
          import("shiki/engine/javascript"),
        ]);
      return createHighlighterCore({
        themes: [TEXTMATE_THEME],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      });
    })();
  }
  return highlighterPromise;
}

async function ensureLanguages(
  hl: HighlighterCore,
  langs: Iterable<string>,
): Promise<void> {
  const missing: string[] = [];
  for (const lang of langs) {
    if (!loadedLangs.has(lang) && LANG_LOADERS[lang]) missing.push(lang);
  }
  if (!missing.length) return;
  const mods = await Promise.all(missing.map((lang) => LANG_LOADERS[lang]!()));
  for (let i = 0; i < missing.length; i++) {
    const lang = missing[i]!;
    if (loadedLangs.has(lang)) continue;
    await hl.loadLanguage(mods[i]!.default);
    loadedLangs.add(lang);
  }
}

function embeddedFenceLangs(text: string): string[] {
  const found = new Set<string>();
  FENCE_LANG_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FENCE_LANG_RE.exec(text)) !== null) {
    const lang = ALIASES[match[1]!.toLowerCase()];
    if (lang && lang !== "markdown") found.add(lang);
  }
  return [...found];
}

/** Tokenize `text` with Shiki TextMate grammars, returning `null` if unsupported. */
export async function highlightWithShiki(
  text: string,
  name: string,
): Promise<SourceToken[] | null> {
  const lang = resolveLang(name);
  if (!lang) return null;
  const hl = await getHighlighter();
  const needed =
    lang === "markdown" ? [lang, ...embeddedFenceLangs(text)] : [lang];
  await ensureLanguages(hl, needed);

  // Shiki splits on \r\n or \n; preserve exact source line endings.
  const lineEndings: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\r" && text[i + 1] === "\n") {
      lineEndings.push("\r\n");
      i++;
    } else if (text[i] === "\n") {
      lineEndings.push("\n");
    }
  }

  const { tokens: lines } = hl.codeToTokens(text, {
    lang,
    theme: "recurse-tokens",
  });
  const out: SourceToken[] = [];
  let hasScope = false;

  for (let i = 0; i < lines.length; i++) {
    for (const tok of lines[i]!) {
      if (!tok.content) continue;
      const cls = tok.color
        ? COLOR_TO_CLASS[tok.color.toUpperCase()]
        : undefined;
      const scopes = cls ? [[cls]] : [];
      if (cls) hasScope = true;
      const prev = out[out.length - 1];
      if (
        prev &&
        prev.scopes.length === scopes.length &&
        (scopes.length === 0 || prev.scopes[0]![0] === scopes[0]![0])
      ) {
        prev.text += tok.content;
      } else {
        out.push({ text: tok.content, scopes });
        if (out.length > MAX_TOKENS) return null;
      }
    }
    const ending = lineEndings[i];
    if (ending) {
      const prev = out[out.length - 1];
      if (prev && prev.scopes.length === 0) prev.text += ending;
      else out.push({ text: ending, scopes: [] });
    }
  }
  return hasScope ? out : [];
}
