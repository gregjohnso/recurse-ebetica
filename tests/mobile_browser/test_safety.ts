import { expect } from "bun:test";
import { expect as browserExpect } from "playwright/test";
import { captureErrors, postFixture, type BrowserTest } from "./common";

export const tests: BrowserTest[] = [
  // Regression: #2509 fail-open reviews were invisible beside the composer toggle.
  async function test_safety_reviewer_unavailable_and_recovers(browser, base) {
    const { agent } = await postFixture(base, "seed-safety-review");
    const pages = await Promise.all(
      [412, 1280].map((width) =>
        browser.newPage({
          viewport: { width, height: 915 },
          isMobile: width === 412,
          hasTouch: width === 412,
        }),
      ),
    );
    const errors = pages.map(captureErrors);
    try {
      for (const page of pages) {
        await page.goto(`${base}#agent=${agent}`);
        await browserExpect(page.locator("#safety-btn .lbl")).toHaveText(
          "Safety review",
        );
        await page.locator("#safety-row.on").waitFor({ state: "attached" });
        await browserExpect(page.locator("#safety-warning")).toBeHidden();
        await browserExpect(page.locator("#safety-btn")).toBeHidden();
        await page.locator("#model-trigger").click();
        await browserExpect(page.locator("#safety-btn")).toBeVisible();
        await page.keyboard.press("Escape");
      }
      const page = pages[0]!;
      const before = await page.locator("#input").boundingBox();
      const send = async () => {
        await page.locator("#input").fill("Run the local command.");
        await page.locator("#send").click();
      };
      await send();
      await page.getByText("SAFETY_TURN_DONE", { exact: true }).waitFor();
      const reasonText = "Safety review unavailable: provider error";
      for (const view of pages) {
        const warning = view.locator("#safety-warning");
        await browserExpect(warning).toBeVisible();
        await browserExpect(warning).toHaveAttribute("title", reasonText);
        await browserExpect(warning).toHaveAttribute("aria-label", reasonText);
        await warning.click();
        await browserExpect(view.locator("#safety-reason")).toHaveText(
          reasonText,
        );
        expect(await view.locator("#safety-btn .lbl").innerText()).toBe(
          "Safety review",
        );
        expect(
          await view.locator("#safety-btn").getAttribute("aria-checked"),
        ).toBe("true");
        expect(
          await view.locator("#safety-btn").getAttribute("aria-label"),
        ).toBe("Safety review, on, unavailable: provider error");
        expect(await view.locator("#safety-row").innerText()).not.toContain(
          "Yolo mode",
        );
        await view.keyboard.press("Escape");
        await view.reload();
        await browserExpect(warning).toBeVisible();
        const shots = process.env.RECURSE_BROWSER_SCREENSHOT_DIR;
        if (shots)
          await view.screenshot({
            path: `${shots}/safety-unavailable-${view.viewportSize()!.width}.png`,
          });
      }
      const after = await page.locator("#input").boundingBox();
      expect(after!.y).toBe(before!.y);
      expect(after!.width).toBe(before!.width);
      await send();
      await browserExpect(
        page.getByText("SAFETY_TURN_DONE", { exact: true }),
      ).toHaveCount(2);
      for (const view of pages) {
        await browserExpect(view.locator("#safety-warning")).toBeHidden();
        await browserExpect(view.locator("#safety-reason")).toBeHidden();
        expect(await view.locator("#safety-btn .lbl").textContent()).toBe(
          "Safety review",
        );
        expect(
          await view.locator("#safety-btn").getAttribute("aria-label"),
        ).toBe("Safety review, on");
      }
      expect(errors).toEqual([[], []]);
    } finally {
      await Promise.all(pages.map((page) => page.close()));
    }
  },
];
