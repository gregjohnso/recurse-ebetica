// Approximation tildes and home paths (~/...) must not trigger strikethrough,
// and delimiters inside inline backtick code spans never close strikethrough.
// Agent messages and agent-authored Artifacts share these boundaries.
import type { MarkedExtension } from "marked";

const WORD_OR_NUM_END = /[\p{L}\p{N}]$/u;
const FORBIDDEN_CLOSE_AFTER = /^[\p{L}\p{N}~/]/u;
const SPACE_OR_TILDE = /^[\s~]/u;

/** If `src` starts a CommonMark backtick code span at `pos`, return the index after its closing backticks; else -1. */
function skipCodeSpan(src: string, pos: number): number {
  let ticks = 0;
  while (pos + ticks < src.length && src[pos + ticks] === "`") ticks++;
  if (!ticks) return -1;
  let i = pos + ticks;
  while (i < src.length) {
    if (src[i] === "`") {
      let run = 0;
      while (i + run < src.length && src[i + run] === "`") run++;
      if (run === ticks) return i + run;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

export const strikethrough: MarkedExtension = {
  tokenizer: { del: () => undefined },
  extensions: [
    {
      name: "del",
      level: "inline",
      tokenizer(src, tokens) {
        const previous = tokens.at(-1)?.raw ?? "";
        if (WORD_OR_NUM_END.test(previous)) return;
        const openMatch = /^(~~?)(?!~)/.exec(src);
        if (!openMatch) return;
        const delim = openMatch[1]!;
        const len = delim.length;
        const afterOpen = src.slice(len);
        if (!afterOpen || SPACE_OR_TILDE.test(afterOpen)) return;
        if (len === 1 && afterOpen.startsWith("/")) return;

        let i = len;
        while (i < src.length) {
          const ch = src[i]!;
          if (ch === "\\") {
            i += 2;
            continue;
          }
          if (ch === "`") {
            const afterCode = skipCodeSpan(src, i);
            if (afterCode !== -1) {
              i = afterCode;
              continue;
            }
            while (i < src.length && src[i] === "`") i++;
            continue;
          }
          if (ch === "~") {
            let run = 0;
            while (i + run < src.length && src[i + run] === "~") run++;
            if (run === len) {
              const prevChar = src[i - 1] ?? "";
              const nextSlice = src.slice(i + run);
              if (
                !SPACE_OR_TILDE.test(prevChar) &&
                !FORBIDDEN_CLOSE_AFTER.test(nextSlice)
              ) {
                const text = src.slice(len, i);
                return {
                  type: "del",
                  raw: src.slice(0, i + run),
                  text,
                  tokens: this.lexer.inlineTokens(text),
                };
              }
              // Same-length tilde that cannot close (e.g. another ~10 or ~/path):
              // do not jump past it to steal a later closing delimiter.
              return;
            }
            i += run;
            continue;
          }
          i++;
        }
        return;
      },
    },
  ],
};
