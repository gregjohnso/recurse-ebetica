import { expect, test } from "bun:test";
import katex from "katex";
import { Marked } from "marked";
import {
  MATH_PLACEHOLDER_ATTR,
  mathExtension,
} from "../../src/markdown_math.js";
import { renderMath } from "../../web/math.js";

const parse = (md: string) => {
  const m = new Marked();
  m.use(mathExtension);
  return m.parse(md) as string;
};

test("renders untrusted commands as text and bounds rendered output", () => {
  const unsafe = renderMath(
    katex,
    "\\href{javascript:alert(1)}{x}",
    false,
    "\\(unsafe\\)",
  );
  expect(unsafe).not.toContain("javascript:");
  const long = "\\(x" + "a".repeat(8_193) + "\\)";
  expect(renderMath(katex, long, false, long)).toBe(
    "\\(x" + "a".repeat(8_193) + "\\)",
  );
});

test("parses GitHub-style $...$ and $$...$$ math without matching currency", () => {
  const html = parse(
    "Features $s_p$ with $P \\ge 0$ (reg $0.5 \\mathrm{ReLU}(0.85 - \\bar z_0)^2$).\n\n$$ [z_{p,0}] = \\Delta^K\n$$",
  );
  const placeholders = [
    ...html.matchAll(new RegExp(`${MATH_PLACEHOLDER_ATTR}="([^"]+)"`, "g")),
  ].map((m) =>
    JSON.parse(
      m[1]!
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#39;/g, "'"),
    ),
  );
  expect(placeholders.map((p) => [p.tex.trim(), p.displayMode])).toEqual([
    ["s_p", false],
    ["P \\ge 0", false],
    ["0.5 \\mathrm{ReLU}(0.85 - \\bar z_0)^2", false],
    ["[z_{p,0}] = \\Delta^K", true],
  ]);

  const currency = parse("Costs $5 and $10, range $5-$10, plus $x$.");
  expect(currency).toContain("Costs $5 and $10, range $5-$10, plus ");
  expect(currency).toContain(MATH_PLACEHOLDER_ATTR);
  expect(parse("Escaped \\$x\\$ stays plain.")).not.toContain(
    MATH_PLACEHOLDER_ATTR,
  );
});
