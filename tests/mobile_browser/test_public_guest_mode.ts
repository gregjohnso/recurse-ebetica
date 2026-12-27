// Tests read-only public guest mode UI, private sidebar lock icon, lower-right visibility toggle above trashcan, and Account default visibility setting.
import { expect } from "bun:test";
import { idleConv, mockConversation, row, tree } from "./conversation_mock";
import { runBrowserTests, type BrowserTest } from "./harness";
import { gotoRoot, waitForLayout } from "./app_page";

const guestAndVisibilityUi: BrowserTest = async (browser, base) => {
  // 1. Operator mode: private icon on sidebar row, visibility toggle right above trashcan, and Account toggle
  {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    let visibility: "public" | "private" = "private";
    let defaultVisibility: "public" | "private" = "private";
    const conv = idleConv([
      row("r1", "user", "hello"),
      row("r2", "assistant", "hi"),
    ]);

    await page.route(`${base}api/tree*`, (route) =>
      route.fulfill({
        json: [{ ...tree()[0], visibility }],
      }),
    );
    await mockConversation(page, base, "main", () => conv);
    await page.route(
      `${base}api/conversations/main/visibility`,
      async (route) => {
        const body = route.request().postDataJSON() as {
          visibility: "public" | "private";
        };
        visibility = body.visibility;
        return route.fulfill({ json: { id: "main", visibility } });
      },
    );
    await page.route(`${base}api/settings/public-access`, async (route) => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON() as {
          default_visibility: "public" | "private";
        };
        defaultVisibility = body.default_visibility;
      }
      return route.fulfill({ json: { default_visibility: defaultVisibility } });
    });

    await gotoRoot(page, base);
    await page.locator('.agent[data-id="main"] .private-mark').waitFor();
    await waitForLayout(page);

    // Visibility button sits right above trashcan in lower right rail with a slight gap
    const railPos = await page.evaluate(() => {
      const vis = document.querySelector<HTMLElement>(
        "#pane-rail > #visibility-btn",
      );
      const trash = document.querySelector<HTMLElement>(
        "#pane-rail > #trash-btn",
      );
      if (!vis || !trash) return null;
      const vr = vis.getBoundingClientRect();
      const tr = trash.getBoundingClientRect();
      return {
        visOn: vis.classList.contains("on"),
        visPrivate: vis.classList.contains("is-private"),
        gapPx: Math.round(tr.top - vr.bottom),
      };
    });
    expect(railPos?.visOn).toBe(true);
    expect(railPos?.visPrivate).toBe(true);
    expect(railPos!.gapPx).toBeGreaterThanOrEqual(6);
    expect(railPos!.gapPx).toBeLessThanOrEqual(20);

    // Clicking visibility toggle switches to public and removes sidebar private lock icon
    await page.locator("#pane-rail > #visibility-btn").click();
    await page.waitForFunction(
      () =>
        !document.querySelector('.agent[data-id="main"] .private-mark') &&
        !document
          .querySelector("#pane-rail > #visibility-btn")
          ?.classList.contains("is-private"),
    );
    expect(visibility).toBe("public");

    // Settings -> Account -> Public access toggles default visibility
    await page.locator("#settings-btn").click();
    await page.locator('#settings-nav button[data-cat="account"]').click();
    await page
      .locator('.settings-section button:has-text("Public access")')
      .click();
    const sel = page.locator('select[name="default_visibility"]');
    await sel.waitFor();
    await sel.selectOption("public");
    await page.waitForFunction(() =>
      document
        .querySelector(".settings-section .msg.ok")
        ?.textContent?.includes("public by default"),
    );
    expect(defaultVisibility).toBe("public");

    await context.close();
  }

  // 2. Public guest mode: subtly shifted palette, upper-left #brand -> /login, disabled chrome/terminal/explorer/main chat, enabled diff & /btw
  {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();
    const conv = idleConv([
      row("r1", "user", "hello"),
      row("r2", "assistant", "public reply"),
    ]);

    await page.route(`${base}api/version*`, async (route) => {
      const resp = await route.fetch();
      const data = (await resp.json()) as Record<string, unknown>;
      return route.fulfill({
        status: 200,
        json: { ...data, auth_mode: "guest" },
      });
    });
    await page.route(`${base}api/tree*`, (route) =>
      route.fulfill({
        json: [{ ...tree()[0], visibility: "public" }],
      }),
    );
    await mockConversation(page, base, "main", () => conv);

    await gotoRoot(page, base);
    await page.waitForFunction(() =>
      document.documentElement.hasAttribute("data-guest"),
    );
    await waitForLayout(page);

    const guestUi = await page.evaluate(() => {
      const btn = (sel: string) =>
        document.querySelector<HTMLButtonElement | HTMLTextAreaElement>(sel);
      const rail = (id: string) =>
        document.querySelector<HTMLButtonElement>(
          `#pane-rail .rail-btn[data-pane="${id}"]`,
        );
      return {
        settingsTitle: btn("#settings-btn")?.title ?? "",
        settingsDisabled: btn("#settings-btn")?.disabled ?? false,
        newSideDisabled: btn("#new-side")?.disabled ?? false,
        inputDisabled: btn("#input")?.disabled ?? false,
        sendDisabled: btn("#send")?.disabled ?? false,
        attachDisabled: btn("#attach")?.disabled ?? false,
        terminalDisabled: rail("terminal")?.disabled ?? false,
        explorerDisabled: rail("explorer")?.disabled ?? false,
        diffDisabled: rail("diff")?.disabled ?? false,
        sideDisabled: rail("side")?.disabled ?? false,
        trashOn:
          document.querySelector("#trash-btn")?.classList.contains("on") ??
          false,
        visOn:
          document.querySelector("#visibility-btn")?.classList.contains("on") ??
          false,
      };
    });
    expect(guestUi.settingsTitle).toBe("Sign in to Recurse");
    expect(guestUi.settingsDisabled).toBe(false);
    expect(guestUi.newSideDisabled).toBe(true);
    expect(guestUi.inputDisabled).toBe(true);
    expect(guestUi.sendDisabled).toBe(true);
    expect(guestUi.attachDisabled).toBe(true);
    expect(guestUi.terminalDisabled).toBe(true);
    expect(guestUi.explorerDisabled).toBe(true);
    expect(guestUi.diffDisabled).toBe(false);
    expect(guestUi.sideDisabled).toBe(false);
    expect(guestUi.trashOn).toBe(false);
    expect(guestUi.visOn).toBe(false);

    // Clicking upper-left Recurse button navigates to /login
    let navigatedToLogin = false;
    await page.route(`${base}login`, (route) => {
      navigatedToLogin = true;
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: "<html><body>login</body></html>",
      });
    });
    await page.locator("#settings-btn").click();
    await page.waitForURL("**/login");
    expect(navigatedToLogin).toBe(true);

    await context.close();
  }
};

export const tests: BrowserTest[] = [guestAndVisibilityUi];

if (import.meta.main) await runBrowserTests([["public-guest-mode", tests]]);
