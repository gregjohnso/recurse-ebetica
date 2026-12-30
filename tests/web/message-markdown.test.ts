import { expect, test } from "bun:test";
import { parseMessageMarkdown } from "../../src/message_markdown.js";

// test-check-allow: T9 Active HTML must remain escaped literal prose.
test("HTML blocks, raw-text elements and attributes render as literal prose", () => {
  const html = parseMessageMarkdown(
    '<title>Heading</title>\n\nAfter the heading.\n\n<script>alert(1)</script>\n\n<img src="/bad" onerror="bad()">',
  );
  expect(html).toContain("&lt;title&gt;Heading&lt;/title&gt;");
  expect(html).toContain("After the heading.");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).toContain(
    "&lt;img src=&quot;/bad&quot; onerror=&quot;bad()&quot;&gt;",
  );
});

test("approximation tildes do not close on tildes inside inline code spans or home paths", () => {
  const paragraph =
    "loss jumped to 1.34 and 2.04 instead of ~0.66. `pr-22480-cleanup` just restored `count_poisson_loss` " +
    "and I launched `exp104t` from `~/projects/cwm/evolutionaryscale-esm4ftt`, giving us a direct test of " +
    "squashed `exp104t` against un-squashed `exp103t` on our combined `exp98t + exp96t` PR model.";
  const html = parseMessageMarkdown(paragraph);
  expect(html).not.toContain("<del>");
  expect(html).toContain("~0.66.");
  expect(html).toContain(
    "<code>~/projects/cwm/evolutionaryscale-esm4ftt</code>",
  );
  expect(html).toContain("<code>exp104t</code>");
  expect(html).toContain("<code>exp103t</code>");
  expect(html).toContain("<code>exp98t + exp96t</code>");

  // Bare ~/path without backticks also does not close an earlier ~0.66.
  const bareHome = parseMessageMarkdown(
    "roughly ~0.66 in ~/projects/repo/file.py today",
  );
  expect(bareHome).not.toContain("<del>");

  // Real strikethrough containing code spans (including tildes inside code) still works.
  const realDel = parseMessageMarkdown(
    "~~old `~/tmp` and `a~~b` text~~ and ~single~",
  );
  expect(realDel).toContain(
    "<del>old <code>~/tmp</code> and <code>a~~b</code> text</del>",
  );
  expect(realDel).toContain("<del>single</del>");

  // Existing approximation tilde corpus remains untouched while valid delimiters still strike through.
  const corpus = parseMessageMarkdown(
    "~5 runs, ..., ~10 seconds; took ~5 min (~10 s each); (~5) and (~10); ~5-~10; ~5 runs.~10 s. ~~old~~ ~old~ **~~a~~**",
  );
  expect(
    Array.from(corpus.matchAll(/<del>(.*?)<\/del>/g), (m) => m[1]),
  ).toEqual(["old", "old", "a"]);
});
