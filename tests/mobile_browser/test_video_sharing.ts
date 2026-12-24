// Tests video upload progress bar, watching a video while uploading, and inline video playback in threads.
import { expect } from "bun:test";
import { idleConv, mockConversation, row, tree } from "./conversation_mock";
import { runBrowserTests, type BrowserTest } from "./harness";
import { gotoRoot, waitForLayout } from "./app_page";

const videoUploadAndInlinePlayback: BrowserTest = async (browser, base) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
  });
  const page = await context.newPage();

  const aid = "a".repeat(32);
  const pubId = "b".repeat(32);
  const conv = idleConv([
    row(
      "r1",
      "user",
      `Here is the clip:\n[demo.mp4](/api/conversations/main/attachments/${aid})`,
    ),
    {
      id: "r2",
      kind: "tool_call",
      role: "tool",
      origin: "tool",
      name: "publish",
      args: "{}",
      text: "",
      live: false,
      files: [
        {
          id: pubId,
          name: "output.mp4",
          size: 1024 * 512,
          inline_media_type: "video/mp4",
        },
      ],
    },
  ]);

  let releaseUpload!: () => void;
  const uploadHeld = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });

  await page.route(`${base}api/tree*`, (route) =>
    route.fulfill({ json: tree() }),
  );
  await mockConversation(page, base, "main", () => conv);
  await page.route(`${base}api/attachments`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await uploadHeld;
    return route.fulfill({
      status: 200,
      json: {
        id: "c".repeat(32),
        url: `/api/conversations/main/attachments/${"c".repeat(32)}`,
        filename: "recording.mp4",
        is_image: false,
      },
    });
  });

  await gotoRoot(page, base);
  await page.locator("#messages .thread-video video.video-player").waitFor();
  await waitForLayout(page);

  // 1. User-shared video renders inline with /preview streaming src and load bar.
  const userVideo = await page.evaluate(() => {
    const frame = document.querySelector(
      "#messages .thread-video .video-frame",
    );
    const vid = frame?.querySelector<HTMLVideoElement>("video.video-player");
    const bar = frame?.querySelector(".video-load-bar[role='progressbar']");
    const caption = document.querySelector<HTMLAnchorElement>(
      "#messages .thread-video-caption",
    );
    return {
      src: vid?.getAttribute("src") ?? "",
      controls: vid?.controls ?? false,
      playsInline: vid?.playsInline ?? false,
      preload: vid?.getAttribute("preload") ?? "",
      hasBar: !!bar,
      captionText: caption?.textContent?.trim() ?? "",
    };
  });
  expect(userVideo.src).toContain(
    `/api/conversations/main/attachments/${aid}/preview`,
  );
  expect(userVideo.controls).toBe(true);
  expect(userVideo.playsInline).toBe(true);
  expect(userVideo.preload).toBe("metadata");
  expect(userVideo.hasBar).toBe(true);
  expect(userVideo.captionText).toBe("demo.mp4");

  // 2. Agent-published video renders inline with /preview streaming src and load bar.
  const agentVideo = await page.evaluate(() => {
    const item = document.querySelector(
      "#messages .agent-attachment-item.video",
    );
    const vid = item?.querySelector<HTMLVideoElement>("video.video-player");
    const bar = item?.querySelector(".video-load-bar[role='progressbar']");
    return {
      src: vid?.getAttribute("src") ?? "",
      hasBar: !!bar,
    };
  });
  expect(agentVideo.src).toContain(
    `/api/conversations/main/attachments/${pubId}/preview`,
  );
  expect(agentVideo.hasBar).toBe(true);

  // 3. Attaching a video shows a video chip with progress bar and opens playable popout while uploading.
  await page.locator("#file-input").setInputFiles({
    name: "recording.mp4",
    mimeType: "video/mp4",
    buffer: Buffer.alloc(64 * 1024, 0),
  });

  const chip = page.locator("#attachments .attach-chip.video.uploading");
  await chip.waitFor();
  await chip.locator(".attach-progress[role='progressbar']").waitFor();
  const chipThumbSrc = await chip
    .locator("video")
    .evaluate((el) => el.getAttribute("src") ?? "");
  expect(chipThumbSrc.startsWith("blob:")).toBe(true);

  // Click the chip while uploading to watch immediately in modal player.
  await chip.locator("button.preview").click();
  const dialog = page.locator("dialog.video-popout[open]");
  await dialog.waitFor();
  const popoutWhileUploading = await dialog.evaluate((el) => {
    const vid = el.querySelector<HTMLVideoElement>("video.video-popout-media");
    const progress = el.querySelector<HTMLElement>(".video-popout-progress");
    const status = el.querySelector<HTMLElement>(".video-popout-status");
    return {
      src: vid?.getAttribute("src") ?? "",
      progressVisible: progress ? !progress.hidden : false,
      statusText: status?.textContent ?? "",
    };
  });
  expect(popoutWhileUploading.src.startsWith("blob:")).toBe(true);
  expect(popoutWhileUploading.progressVisible).toBe(true);
  expect(popoutWhileUploading.statusText).toMatch(/Uploading|Finishing/);

  // Complete the upload and verify progress clears to Uploaded while player stays open.
  releaseUpload();
  await page
    .locator("#attachments .attach-chip.video:not(.uploading)")
    .waitFor();
  const popoutAfterUpload = await dialog.evaluate((el) => {
    const progress = el.querySelector<HTMLElement>(".video-popout-progress");
    const status = el.querySelector<HTMLElement>(".video-popout-status");
    return {
      progressVisible: progress ? !progress.hidden : false,
      statusText: status?.textContent ?? "",
    };
  });
  expect(popoutAfterUpload.progressVisible).toBe(false);
  expect(popoutAfterUpload.statusText).toBe("Uploaded");

  await dialog.locator(".video-popout-close").click();
  expect(await page.locator("dialog.video-popout[open]").count()).toBe(0);

  await context.close();
};

export const tests: BrowserTest[] = [videoUploadAndInlinePlayback];

if (import.meta.main) await runBrowserTests([["video-sharing", tests]]);
