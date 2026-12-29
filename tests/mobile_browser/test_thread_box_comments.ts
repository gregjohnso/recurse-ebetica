// Tests Cmd/Ctrl-drag box commenting on figures rendered inside the normal chat thread.
import { expect } from "bun:test";
import zlib from "node:zlib";
import { idleConv, mockConversation, row, tree } from "./conversation_mock";
import { runBrowserTests, type BrowserTest } from "./harness";
import { gotoRoot, waitForLayout } from "./app_page";

function solidPng(width: number, height: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const kind = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([kind, data])), 0);
    return Buffer.concat([len, kind, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (width * 3 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      raw[rowOff + 1 + x * 3] = 40;
      raw[rowOff + 2 + x * 3] = 120;
      raw[rowOff + 3 + x * 3] = 200;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const threadBoxComments: BrowserTest = async (browser, base) => {
  const png = solidPng(200, 140);
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  let uploadedCount = 0;
  const uploadedFilenames: string[] = [];
  const deliveredMessages: string[] = [];
  const conv = idleConv([
    row("r1", "user", "show figure"),
    {
      id: "pub1",
      kind: "tool_call",
      role: "tool",
      origin: "tool",
      text: "",
      name: "publish_attachment",
      result: "published",
      attachment: {
        id: "fig1",
        name: "ag_vs_shrimp.png",
        size: png.length,
        inline_media_type: "image/png",
      },
      live: false,
    },
    row("r2", "assistant", "Here is the comparison figure."),
  ]);

  await page.route(`${base}api/tree*`, (route) =>
    route.fulfill({ json: tree() }),
  );
  await mockConversation(page, base, "main", () => conv);
  await page.route("**/api/conversations/main/attachments/fig1**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "image/png",
      body: png,
    }),
  );
  await page.route(`${base}api/attachments`, async (route) => {
    uploadedCount += 1;
    const raw = route.request().postDataBuffer()?.toString("utf8") || "";
    const m = /filename="([^"]+)"/.exec(raw);
    if (m?.[1]) uploadedFilenames.push(m[1]);
    return route.fulfill({
      status: 200,
      json: {
        url: `/api/conversations/main/attachments/crop${uploadedCount}/preview`,
        is_image: true,
        filename: m?.[1] || `crop-${uploadedCount}.jpg`,
      },
    });
  });
  await page.route("**/api/conversations/main/attachments/crop**", (route) =>
    route.fulfill({ status: 200, contentType: "image/png", body: png }),
  );
  await page.route(`${base}api/conversations/main/deliver`, async (route) => {
    const body = route.request().postDataJSON() as {
      content?: string;
      text?: string;
    };
    deliveredMessages.push(body.content || body.text || "");
    return route.fulfill({
      status: 200,
      json: { ok: true, id: "main", message_id: "m1" },
    });
  });

  await gotoRoot(page, base);
  const frame = page.locator("#messages .thread-box-frame.report-box-frame");
  await frame.waitFor();
  await page.waitForFunction(() => {
    const img = document.querySelector<HTMLImageElement>(
      "#messages .thread-box-frame img",
    );
    return !!img && img.complete && img.naturalWidth === 200;
  });
  await waitForLayout(page);

  // Frame hugs the exact rendered image rect (caption bar stays outside).
  const rects = await page.evaluate(() => {
    const f = document
      .querySelector("#messages .thread-box-frame")!
      .getBoundingClientRect();
    const img = document
      .querySelector("#messages .thread-box-frame img")!
      .getBoundingClientRect();
    return {
      fw: Math.round(f.width),
      fh: Math.round(f.height),
      iw: Math.round(img.width),
      ih: Math.round(img.height),
    };
  });
  expect(rects.fw).toBe(rects.iw);
  expect(rects.fh).toBe(rects.ih);

  // Modifier-drag draws a box, opens the floating comment popover, and does NOT open Files/popout.
  const box = (await frame.boundingBox())!;
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.down(mod);
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  await page.mouse.move(box.x + 120, box.y + 90, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up(mod);

  const popover = page.locator(".thread-box-popover");
  await popover.waitFor({ state: "visible" });
  expect(await page.locator("#messages mark.report-cbox").count()).toBe(1);
  expect(await page.locator("dialog.image-popout[open]").count()).toBe(0);

  // Staging box 1 attaches the crop chip and appends coordinates + comment to #input.
  await popover.locator("textarea").fill("fix panel e legend");
  await popover.locator(".report-comment-popover-submit").click();
  await popover.waitFor({ state: "hidden" });

  await page.waitForFunction(
    () => document.querySelectorAll("#attachments .attach-chip").length === 1,
  );
  const draft1 = await page.locator("#input").inputValue();
  expect(draft1).toContain("box 1 (ag_vs_shrimp.png");
  expect(draft1).toContain("attached as ag_vs_shrimp-box-1.jpg");
  expect(draft1).toContain("fix panel e legend");
  expect(uploadedFilenames[0]).toBe("ag_vs_shrimp-box-1.jpg");

  // Second modifier-drag + Ctrl/Cmd+Enter stages box 2 and sends the combined message.
  await page.keyboard.down(mod);
  await page.mouse.move(box.x + 130, box.y + 30);
  await page.mouse.down();
  await page.mouse.move(box.x + 185, box.y + 115, { steps: 6 });
  await page.mouse.up();
  await page.keyboard.up(mod);

  await popover.waitFor({ state: "visible" });
  await popover.locator("textarea").fill("check colorbar");
  await popover.locator("textarea").press(`${mod}+Enter`);
  await popover.waitFor({ state: "hidden" });

  await page.waitForFunction(() => {
    const val = document.querySelector<HTMLTextAreaElement>("#input")?.value;
    return val === "";
  });
  expect(uploadedCount).toBe(2);
  expect(uploadedFilenames[1]).toBe("ag_vs_shrimp-box-2.jpg");
  expect(deliveredMessages.length).toBe(1);
  expect(deliveredMessages[0]).toContain("fix panel e legend");
  expect(deliveredMessages[0]).toContain("check colorbar");
  expect(deliveredMessages[0]).toContain("ag_vs_shrimp-box-1.jpg");
  expect(deliveredMessages[0]).toContain("ag_vs_shrimp-box-2.jpg");

  await context.close();
};

export const tests: BrowserTest[] = [threadBoxComments];

if (import.meta.main) await runBrowserTests([["thread-box-comments", tests]]);
