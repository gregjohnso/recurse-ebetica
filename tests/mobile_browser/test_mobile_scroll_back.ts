// Regression: mobile scroll-back paging keeps the reader's visible row anchored without jumping.
import { expect } from "bun:test";
import { idleConv, mockConversation, row, tree } from "./conversation_mock";
import { runBrowserTests, type BrowserTest } from "./harness";
import { gotoRoot, waitForLayout } from "./app_page";

const allRows = Array.from({ length: 260 }, (_, i) =>
  row(
    `r${String(i + 1).padStart(4, "0")}`,
    i % 2 ? "assistant" : "user",
    i % 2
      ? `Reply ${i + 1}: ` +
          "Detailed explanation wrapping across multiple lines on a mobile viewport. ".repeat(
            4,
          )
      : `Prompt ${i + 1}: checking scroll back on mobile`,
  ),
);

const mobileScrollBackAnchorsVisibleRow: BrowserTest = async (
  browser,
  base,
) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const conv = idleConv(allRows);
  await page.route(`${base}api/tree*`, (route) =>
    route.fulfill({ json: tree() }),
  );
  await mockConversation(page, base, "main", () => conv);

  await gotoRoot(page, base);
  await page.locator("#messages [data-row-id]").last().waitFor();
  await waitForLayout(page);

  const overflowAnchor = await page.evaluate(
    () => getComputedStyle(document.querySelector("#scroll")!).overflowAnchor,
  );
  expect(overflowAnchor).toBe("none");

  const scrollUpAndCheck = async (
    targetScrollTop: number,
    holdTouch: boolean,
  ) => {
    const res = await page.evaluate(
      async ({ topTarget, hold }) => {
        const s = document.querySelector<HTMLElement>("#scroll")!;
        if (hold) s.dispatchEvent(new Event("touchstart"));
        s.dispatchEvent(new Event("touchmove"));
        s.scrollTop = topTarget;
        s.dispatchEvent(new Event("scroll"));

        const sRect = s.getBoundingClientRect();
        const visible = [
          ...document.querySelectorAll<HTMLElement>("#messages [data-row-id]"),
        ].find((el) => el.getBoundingClientRect().bottom > sRect.top);
        const anchorId = visible?.dataset.rowId ?? null;
        const beforeTop = visible
          ? visible.getBoundingClientRect().top - sRect.top
          : null;
        const countBefore = document.querySelectorAll(
          "#messages [data-row-id]",
        ).length;

        if (hold) {
          await new Promise((r) => setTimeout(r, 80));
          s.dispatchEvent(new Event("touchend"));
        }

        const start = performance.now();
        while (performance.now() - start < 4000) {
          if (
            document.querySelectorAll("#messages [data-row-id]").length >
            countBefore
          )
            break;
          await new Promise((r) => setTimeout(r, 20));
        }
        await new Promise((r) => setTimeout(r, 250));

        const anchorAfter = anchorId
          ? document.querySelector<HTMLElement>(
              `#messages [data-row-id="${CSS.escape(anchorId)}"]`,
            )
          : null;
        const afterTop = anchorAfter
          ? anchorAfter.getBoundingClientRect().top -
            s.getBoundingClientRect().top
          : null;
        const controlsAway =
          document
            .querySelector("#conv-controls")
            ?.classList.contains("away") ?? false;
        return {
          anchorId,
          countBefore,
          countAfter: document.querySelectorAll("#messages [data-row-id]")
            .length,
          driftPx:
            beforeTop !== null && afterTop !== null
              ? Math.abs(afterTop - beforeTop)
              : null,
          scrollTopAfter: s.scrollTop,
          controlsAway,
        };
      },
      { topTarget: targetScrollTop, hold: holdTouch },
    );
    expect(res.countAfter).toBeGreaterThan(res.countBefore);
    expect(res.driftPx).not.toBeNull();
    expect(res.driftPx!).toBeLessThanOrEqual(2);
    expect(res.controlsAway).toBe(false);
  };

  // Page 1: upward scroll loads older history and keeps visible row anchored.
  await scrollUpAndCheck(120, false);
  // Page 2: repeated upward paging while touch is held then released.
  await scrollUpAndCheck(180, true);

  // Async above-viewport growth (simulating late-loading image/Mermaid in prepended rows).
  const asyncDrift = await page.evaluate(async () => {
    const s = document.querySelector<HTMLElement>("#scroll")!;
    const sRect = s.getBoundingClientRect();
    const visible = [
      ...document.querySelectorAll<HTMLElement>("#messages [data-row-id]"),
    ].find((el) => el.getBoundingClientRect().bottom > sRect.top);
    const anchorId = visible?.dataset.rowId ?? null;
    const beforeTop = visible
      ? visible.getBoundingClientRect().top - sRect.top
      : null;
    const oldest = document.querySelector<HTMLElement>(
      "#messages [data-row-id]",
    );
    if (oldest) oldest.style.paddingTop = "420px";
    await new Promise((r) => setTimeout(r, 200));
    const anchorAfter = anchorId
      ? document.querySelector<HTMLElement>(
          `#messages [data-row-id="${CSS.escape(anchorId)}"]`,
        )
      : null;
    const afterTop = anchorAfter
      ? anchorAfter.getBoundingClientRect().top - s.getBoundingClientRect().top
      : null;
    return beforeTop !== null && afterTop !== null
      ? Math.abs(afterTop - beforeTop)
      : null;
  });
  expect(asyncDrift).not.toBeNull();
  expect(asyncDrift!).toBeLessThanOrEqual(2);

  await context.close();
};

export const tests: BrowserTest[] = [mobileScrollBackAnchorsVisibleRow];

if (import.meta.main) await runBrowserTests([["mobile-scroll-back", tests]]);
