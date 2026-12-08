// Fast headless Chromium UI parity and regression gate across Desktop,
// Jobwatch TUI, Mobile, /btw embed, and file/Markdown viewers.
// Run: bun tools/ui_audit.ts [--url http://127.0.0.1:8787] [--agent <id>] [--screenshots <dir>]
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

function parseArgs(argv: string[]) {
  let url = "http://127.0.0.1:8787";
  let agent = "";
  let screenshots = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url" && argv[i + 1]) url = argv[++i]!;
    else if (a === "--agent" && argv[i + 1]) agent = argv[++i]!;
    else if (a === "--screenshots" && argv[i + 1]) screenshots = argv[++i]!;
  }
  return { url: url.replace(/\/$/, ""), agent, screenshots };
}

const results: CheckResult[] = [];
const check = (name: string, ok: boolean, detail: string) =>
  results.push({ name, ok, detail });

const {
  url,
  agent: requestedAgent,
  screenshots,
} = parseArgs(process.argv.slice(2));
if (screenshots) mkdirSync(screenshots, { recursive: true });

const browser = await chromium.launch();
try {
  // 1. Desktop Studio audit (1280x800)
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 2,
  });
  const startUrl = requestedAgent ? `${url}/#agent=${requestedAgent}` : url;
  await page.goto(startUrl, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("#agent-list .agent", { timeout: 10000 });
  await page.waitForTimeout(1200);

  const activeAgent =
    requestedAgent ||
    (await page.evaluate(
      () =>
        document.querySelector<HTMLElement>("#agent-list .agent.selected")
          ?.dataset.id ||
        document.querySelector<HTMLElement>("#agent-list .agent")?.dataset.id ||
        "",
    ));

  const desktopChrome = await page.evaluate(() => {
    const rect = (sel: string) =>
      document.querySelector<HTMLElement>(sel)?.getBoundingClientRect() ?? null;
    const settings = rect("#agent-list-foot #settings-btn");
    const plus = rect("#agent-list-foot #new-side");
    const chatCard = rect("#dock .dv-groupview");
    const railBtns = Array.from(
      document.querySelectorAll<HTMLElement>("#pane-rail .rail-btn"),
    ).filter(
      (b) => getComputedStyle(b).display !== "none" && b.offsetHeight > 0,
    );
    const firstRail =
      Array.from(document.querySelectorAll<HTMLElement>("#pane-rail button"))
        .find(
          (b) => getComputedStyle(b).display !== "none" && b.offsetHeight > 0,
        )
        ?.getBoundingClientRect() ?? null;
    const railGap =
      railBtns.length >= 2
        ? Math.round(
            railBtns[1]!.getBoundingClientRect().top -
              railBtns[0]!.getBoundingClientRect().bottom,
          )
        : null;
    const firstHdr = document.querySelector<HTMLElement>(
      "#agent-list > .tree-section-header:first-child",
    );
    const comp = rect("#composer");
    const ctrl = rect("#conv-controls");
    const wrap = document.querySelector<HTMLElement>("#composer-wrap");
    return {
      settingsTop: settings ? Math.round(settings.top) : null,
      plusTop: plus ? Math.round(plus.top) : null,
      chatTop: chatCard ? Math.round(chatCard.top) : null,
      firstRailTop: firstRail ? Math.round(firstRail.top) : null,
      railGap,
      firstHdrMarginTop: firstHdr ? getComputedStyle(firstHdr).marginTop : null,
      rootFont: getComputedStyle(document.documentElement).fontSize,
      bodyFont: getComputedStyle(document.body).fontSize,
      composerH: comp ? Math.round(comp.height) : null,
      controlsH: ctrl ? Math.round(ctrl.height) : null,
      wrapPadBottom: wrap ? getComputedStyle(wrap).paddingBottom : null,
    };
  });

  const topsAligned =
    desktopChrome.chatTop !== null &&
    desktopChrome.settingsTop !== null &&
    desktopChrome.plusTop !== null &&
    desktopChrome.firstRailTop !== null &&
    Math.abs(desktopChrome.settingsTop - desktopChrome.chatTop) <= 1 &&
    Math.abs(desktopChrome.plusTop - desktopChrome.chatTop) <= 1 &&
    Math.abs(desktopChrome.firstRailTop - desktopChrome.chatTop) <= 1;
  check(
    "desktop top alignment (LHS/Chat/RHS)",
    topsAligned,
    `settings=${desktopChrome.settingsTop} plus=${desktopChrome.plusTop} chat=${desktopChrome.chatTop} rail=${desktopChrome.firstRailTop}`,
  );
  check(
    "desktop LHS first section header top gap",
    desktopChrome.firstHdrMarginTop === null ||
      desktopChrome.firstHdrMarginTop === "0px",
    `marginTop=${desktopChrome.firstHdrMarginTop}`,
  );
  check(
    "desktop RHS rail vertical gap",
    desktopChrome.railGap !== null && desktopChrome.railGap <= 4,
    `gap=${desktopChrome.railGap}px`,
  );

  // Open Files tab & Explorer tab to compare viewer headers + Source editor alignment
  await page.click('#pane-rail button[data-pane="explorer"]');
  await page.waitForTimeout(500);
  if (screenshots)
    await page.screenshot({ path: join(screenshots, "desktop.png") });

  // Open a Markdown file and verify Source editor caret alignment
  await page.locator(".explorer-controls input").fill("AGENTS.md");
  await page.waitForTimeout(500);
  const mdCount = await page.locator(".explorer-result").count();
  let explorerTabMetrics: {
    barH: number | null;
    borderBottom: string | null;
    bg: string | null;
    fontSize: string | null;
    fontWeight: string | null;
    btnW: number | null;
    btnH: number | null;
  } | null = null;
  if (mdCount > 0) {
    await page.locator(".explorer-result").first().click();
    await page.waitForTimeout(700);
    explorerTabMetrics = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(
        "#dock .file-tab .explorer-filebar",
      );
      const title = bar?.querySelector<HTMLElement>(".explorer-filename");
      const btn = bar?.querySelector<HTMLElement>(
        ".explorer-draw, .explorer-refresh, .explorer-download",
      );
      return {
        barH: bar ? Math.round(bar.getBoundingClientRect().height) : null,
        borderBottom: bar ? getComputedStyle(bar).borderBottomWidth : null,
        bg: bar ? getComputedStyle(bar).backgroundColor : null,
        fontSize: title ? getComputedStyle(title).fontSize : null,
        fontWeight: title ? getComputedStyle(title).fontWeight : null,
        btnW: btn ? Math.round(btn.getBoundingClientRect().width) : null,
        btnH: btn ? Math.round(btn.getBoundingClientRect().height) : null,
      };
    });

    const sourceBtn = page.locator(".html-file-modes button", {
      hasText: "Source",
    });
    if ((await sourceBtn.count()) > 0) {
      await sourceBtn.click();
      await page.waitForTimeout(600);
      const editor = await page.evaluate(() => {
        const pre = document.querySelector<HTMLElement>(
          ".explorer-editor-highlight",
        );
        const code = document.querySelector<HTMLElement>(
          ".explorer-editor-highlight code",
        );
        const ta =
          document.querySelector<HTMLTextAreaElement>(".explorer-editor");
        if (!pre || !code || !ta) return null;
        const boldOrItalic = Array.from(code.querySelectorAll("span")).filter(
          (s) => {
            const st = getComputedStyle(s);
            return st.fontWeight !== "400" || st.fontStyle !== "normal";
          },
        ).length;
        return {
          clientWMatch: pre.clientWidth === ta.clientWidth,
          preW: pre.clientWidth,
          taW: ta.clientWidth,
          scrollHDiff: Math.abs(pre.scrollHeight - ta.scrollHeight),
          boldOrItalic,
        };
      });
      if (editor) {
        check(
          "Source editor overlay metrics match",
          editor.clientWMatch &&
            editor.scrollHDiff <= 20 &&
            editor.boldOrItalic === 0,
          `clientW=${editor.preW}/${editor.taW} scrollHDiff=${editor.scrollHDiff}px boldOrItalic=${editor.boldOrItalic}`,
        );
      }
    }
  }

  // Open a Files attachment tab if the conversation has files, and compare to Explorer header
  const filesRail = page.locator('#pane-rail button[data-pane="files"]');
  if ((await filesRail.count()) > 0 && (await filesRail.isVisible())) {
    await filesRail.click();
    await page.waitForTimeout(700);
    const firstFileBtn = page
      .locator('.pane-body[data-pane="files"] button')
      .first();
    if ((await firstFileBtn.count()) > 0) {
      await firstFileBtn.click();
      await page.waitForTimeout(700);
      const filesTab = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>(
          "#dock .file-tab > .pane-powerbar:has(.files-detail-head)",
        );
        const title = bar?.querySelector<HTMLElement>(".files-name");
        const btn = bar?.querySelector<HTMLElement>(
          ".files-actions :is(button, a)",
        );
        const sub = document.querySelector<HTMLElement>(
          "#dock .file-tab .files-detail-bar",
        );
        return bar
          ? {
              barH: Math.round(bar.getBoundingClientRect().height),
              borderBottom: getComputedStyle(bar).borderBottomWidth,
              bg: getComputedStyle(bar).backgroundColor,
              fontSize: title ? getComputedStyle(title).fontSize : null,
              fontWeight: title ? getComputedStyle(title).fontWeight : null,
              btnW: btn ? Math.round(btn.getBoundingClientRect().width) : null,
              btnH: btn ? Math.round(btn.getBoundingClientRect().height) : null,
              subDisplay: sub ? getComputedStyle(sub).display : null,
            }
          : null;
      });
      if (filesTab && explorerTabMetrics) {
        const parity =
          Math.abs((filesTab.barH ?? 0) - (explorerTabMetrics.barH ?? 0)) <=
            1 &&
          filesTab.borderBottom === explorerTabMetrics.borderBottom &&
          filesTab.bg === explorerTabMetrics.bg &&
          filesTab.fontSize === explorerTabMetrics.fontSize &&
          filesTab.fontWeight === explorerTabMetrics.fontWeight &&
          filesTab.btnW === explorerTabMetrics.btnW &&
          filesTab.btnH === explorerTabMetrics.btnH &&
          filesTab.subDisplay === "none";
        check(
          "Files tab vs Explorer tab header parity",
          parity,
          `files=(h:${filesTab.barH},btn:${filesTab.btnW}x${filesTab.btnH},sub:${filesTab.subDisplay}) vs explorer=(h:${explorerTabMetrics.barH},btn:${explorerTabMetrics.btnW}x${explorerTabMetrics.btnH})`,
        );
      }
    }
  }

  // Open Changes (Diff) pane if available and verify its powerbar matches Explorer
  const diffRail = page.locator('#pane-rail button[data-pane="diff"]');
  if ((await diffRail.count()) > 0 && (await diffRail.isVisible())) {
    await diffRail.click();
    await page.waitForTimeout(700);
    const diffBar = await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>(
        '#dock .pane-col[data-pane="diff"] > .pane-powerbar',
      );
      const btn = bar?.querySelector<HTMLElement>(
        ".pane-powerbar-overflow > summary",
      );
      return bar
        ? {
            barH: Math.round(bar.getBoundingClientRect().height),
            borderBottom: getComputedStyle(bar).borderBottomWidth,
            bg: getComputedStyle(bar).backgroundColor,
            btnW: btn ? Math.round(btn.getBoundingClientRect().width) : null,
            btnH: btn ? Math.round(btn.getBoundingClientRect().height) : null,
          }
        : null;
    });
    if (diffBar && explorerTabMetrics) {
      check(
        "Changes (Diff) powerbar matches Explorer header",
        Math.abs(diffBar.barH - (explorerTabMetrics.barH ?? 0)) <= 4 &&
          diffBar.borderBottom === explorerTabMetrics.borderBottom &&
          diffBar.bg === explorerTabMetrics.bg &&
          (diffBar.btnW === null ||
            (diffBar.btnW === explorerTabMetrics.btnW &&
              diffBar.btnH === explorerTabMetrics.btnH)),
        `diff=(h:${diffBar.barH},b:${diffBar.borderBottom},btn:${diffBar.btnW}x${diffBar.btnH}) vs explorer=(h:${explorerTabMetrics.barH},btn:${explorerTabMetrics.btnW}x${explorerTabMetrics.btnH})`,
      );
    }
  }

  // 2. Jobwatch TUI audit (same page, toggle data-tui without mutating saved config)
  await page.evaluate(() =>
    document.documentElement.setAttribute("data-tui", ""),
  );
  await page.waitForTimeout(300);
  const tui = await page.evaluate(() => {
    const closeBtn = document.querySelector<HTMLElement>(
      "#dock .dv-tab .dv-default-tab-action",
    );
    const before = closeBtn ? getComputedStyle(closeBtn, "::before") : null;
    const after = closeBtn ? getComputedStyle(closeBtn, "::after") : null;
    const settingsSvg = document.querySelector<Element>("#settings-btn svg");
    const sr = settingsSvg?.getBoundingClientRect();
    const railSvgs = Array.from(
      document.querySelectorAll("#pane-rail button svg"),
    ).filter((s) => getComputedStyle(s).display !== "none").length;
    return {
      beforeContent: before?.content ?? null,
      beforeTransform: before?.transform ?? null,
      afterDisplay: after?.display ?? null,
      settingsIconW: sr ? Math.round(sr.width) : 0,
      railSvgs,
    };
  });
  check(
    "Jobwatch TUI tab close & minimalistic icons",
    tui.beforeContent === '"×"' &&
      tui.beforeTransform === "none" &&
      tui.afterDisplay === "none" &&
      tui.settingsIconW >= 14 &&
      tui.railSvgs >= 4,
    `close=(${tui.beforeContent},tf:${tui.beforeTransform},after:${tui.afterDisplay}) settingsW=${tui.settingsIconW} railSvgs=${tui.railSvgs}`,
  );
  if (screenshots)
    await page.screenshot({ path: join(screenshots, "tui.png") });
  await page.close();

  // 3. Embedded /btw side chat parity (450x760, ?embed=1)
  const embedPage = await browser.newPage({
    viewport: { width: 450, height: 760 },
    deviceScaleFactor: 2,
  });
  await embedPage.goto(
    `${url}/?embed=1${activeAgent ? `#agent=${activeAgent}` : ""}`,
    { waitUntil: "domcontentloaded" },
  );
  await embedPage.waitForTimeout(1000);
  const embed = await embedPage.evaluate(() => {
    const comp = document.querySelector("#composer")?.getBoundingClientRect();
    const ctrl = document
      .querySelector("#conv-controls")
      ?.getBoundingClientRect();
    const wrap = document.querySelector<HTMLElement>("#composer-wrap");
    return {
      rootFont: getComputedStyle(document.documentElement).fontSize,
      bodyFont: getComputedStyle(document.body).fontSize,
      composerH: comp ? Math.round(comp.height) : null,
      controlsVisible: !!ctrl && ctrl.height > 0,
      controlsBelow: !!ctrl && !!comp && ctrl.top >= comp.bottom,
      wrapPadBottom: wrap ? getComputedStyle(wrap).paddingBottom : null,
    };
  });
  check(
    "/btw embed matches desktop font & bottom composer",
    embed.rootFont === desktopChrome.rootFont &&
      embed.bodyFont === desktopChrome.bodyFont &&
      embed.composerH === desktopChrome.composerH &&
      embed.controlsVisible &&
      embed.controlsBelow &&
      embed.wrapPadBottom === desktopChrome.wrapPadBottom,
    `root=${embed.rootFont}/${desktopChrome.rootFont} compH=${embed.composerH}/${desktopChrome.composerH} ctrlBelow=${embed.controlsBelow} padB=${embed.wrapPadBottom}/${desktopChrome.wrapPadBottom}`,
  );
  if (screenshots)
    await embedPage.screenshot({ path: join(screenshots, "embed.png") });
  await embedPage.close();

  // 4. Mobile audit (390x844)
  const mobilePage = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  await mobilePage.goto(url, { waitUntil: "domcontentloaded" });
  await mobilePage.waitForTimeout(1200);
  const mobile = await mobilePage.evaluate(() => {
    const img = document.querySelector<HTMLElement>("#brand > img");
    const settings = document.querySelector<HTMLElement>(
      "#brand #settings-btn",
    );
    const foot = document.querySelector<HTMLElement>("#agent-list-foot");
    return {
      brandImgDisplay: img ? getComputedStyle(img).display : null,
      settingsW: settings
        ? Math.round(settings.getBoundingClientRect().width)
        : 0,
      footDisplay: foot ? getComputedStyle(foot).display : null,
    };
  });
  check(
    "mobile header hides duplicate brand icon & desktop foot",
    mobile.brandImgDisplay === "none" &&
      mobile.settingsW > 0 &&
      mobile.footDisplay === "none",
    `brandImg=${mobile.brandImgDisplay} settingsW=${mobile.settingsW} foot=${mobile.footDisplay}`,
  );
  if (screenshots)
    await mobilePage.screenshot({ path: join(screenshots, "mobile.png") });
  await mobilePage.close();
} finally {
  await browser.close();
}

let failed = 0;
for (const r of results) {
  const tag = r.ok ? "PASS" : "FAIL";
  if (!r.ok) failed++;
  console.log(`${tag}  ${r.name} — ${r.detail}`);
}
if (screenshots) console.log(`Screenshots saved to ${screenshots}`);
if (failed > 0) process.exit(1);
