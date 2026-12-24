// Shared streaming video player with buffered-loading bar and instant popout
// preview for in-flight video uploads.
import { html, type TemplateResult } from "lit";
import { CLOSE_ICON } from "./icons.js";

const VIDEO_EXT_RE = /\.(?:mp4|m4v|webm|ogv|mov)$/i;

export function isVideoFilename(name: string): boolean {
  return VIDEO_EXT_RE.test(name.trim());
}

export function isVideoFile(file: File): boolean {
  return (
    (!!file.type && file.type.startsWith("video/")) ||
    isVideoFilename(file.name || "")
  );
}

/** Computes buffered coverage [0..100] from the player's media ranges. */
export function videoBufferedPercent(video: HTMLVideoElement): number | null {
  const duration = video.duration;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const { buffered } = video;
  if (!buffered || buffered.length === 0) return 0;
  let maxEnd = 0;
  for (let i = 0; i < buffered.length; i++) {
    const end = buffered.end(i);
    if (end > maxEnd) maxEnd = end;
  }
  return Math.max(0, Math.min(100, (maxEnd / duration) * 100));
}

function syncVideoLoadBar(event: Event): void {
  const video = event.currentTarget;
  if (!(video instanceof HTMLVideoElement)) return;
  const frame = video.closest<HTMLElement>(".video-frame");
  const bar = frame?.querySelector<HTMLElement>(".video-load-bar");
  const fill = bar?.querySelector<HTMLElement>(".video-load-fill");
  if (!frame || !bar || !fill) return;
  if (event.type === "error") {
    frame.dataset.loadState = "error";
    bar.setAttribute("aria-valuenow", "0");
    fill.style.width = "0%";
    return;
  }
  const pct = videoBufferedPercent(video);
  const waiting = event.type === "waiting" || event.type === "loadstart";
  if (pct === null) {
    frame.dataset.loadState = waiting ? "loading" : "ready";
    bar.dataset.indeterminate = waiting ? "true" : "false";
    bar.removeAttribute("aria-valuenow");
    fill.style.width = waiting ? "35%" : "0%";
    return;
  }
  const rounded = Math.round(pct);
  bar.dataset.indeterminate = "false";
  bar.setAttribute("aria-valuenow", String(rounded));
  fill.style.width = `${pct.toFixed(1)}%`;
  if (pct >= 99.5) frame.dataset.loadState = "complete";
  else if (waiting || video.readyState < 3)
    frame.dataset.loadState = "buffering";
  else frame.dataset.loadState = "loading";
}

export function videoPlayerTemplate(options: {
  src: string;
  label: string;
  className?: string;
}): TemplateResult {
  const cls = options.className ? ` ${options.className}` : "";
  return html`<div class="video-frame" data-load-state="idle">
    <video
      class=${`video-player${cls}`}
      controls
      playsinline
      preload="metadata"
      src=${options.src}
      aria-label=${options.label}
      @loadstart=${syncVideoLoadBar}
      @loadedmetadata=${syncVideoLoadBar}
      @progress=${syncVideoLoadBar}
      @canplay=${syncVideoLoadBar}
      @canplaythrough=${syncVideoLoadBar}
      @waiting=${syncVideoLoadBar}
      @playing=${syncVideoLoadBar}
      @ended=${syncVideoLoadBar}
      @error=${syncVideoLoadBar}
    ></video>
    <div
      class="video-load-bar"
      role="progressbar"
      aria-label="Video loading progress"
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow="0"
    >
      <span class="video-load-fill"></span>
    </div>
  </div>`;
}

export interface VideoPopoutProgress {
  status: "uploading" | "ready" | "failed";
  percent: number | null;
}

export interface VideoPopoutHandle {
  updateProgress(progress: VideoPopoutProgress): void;
  close(): void;
}

let activeDialog: HTMLDialogElement | null = null;
let activeCleanup: (() => void) | null = null;

/** Opens a native modal player so staged/uploading videos can be watched right away. */
export function openVideoPopout(options: {
  src: string;
  title: string;
  progress?: VideoPopoutProgress;
  onClose?: () => void;
}): VideoPopoutHandle {
  activeCleanup?.();

  const dialog = document.createElement("dialog");
  dialog.className = "video-popout";
  dialog.setAttribute("aria-label", options.title || "Video preview");

  const surface = document.createElement("div");
  surface.className = "video-popout-surface";

  const header = document.createElement("div");
  header.className = "video-popout-head";

  const heading = document.createElement("span");
  heading.className = "video-popout-title";
  heading.textContent = options.title || "Video";
  heading.title = options.title || "Video";

  const statusText = document.createElement("span");
  statusText.className = "video-popout-status";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "icon-btn video-popout-close";
  closeBtn.innerHTML = CLOSE_ICON;
  closeBtn.setAttribute("aria-label", "Close video preview");
  closeBtn.title = "Close";

  header.append(heading, statusText, closeBtn);

  const progressTrack = document.createElement("div");
  progressTrack.className = "video-popout-progress";
  progressTrack.setAttribute("role", "progressbar");
  progressTrack.setAttribute("aria-label", "Upload progress");
  progressTrack.setAttribute("aria-valuemin", "0");
  progressTrack.setAttribute("aria-valuemax", "100");
  const progressFill = document.createElement("span");
  progressFill.className = "video-popout-progress-fill";
  progressTrack.appendChild(progressFill);

  const video = document.createElement("video");
  video.className = "video-popout-media";
  video.controls = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = options.src;
  video.setAttribute("aria-label", options.title || "Video preview");

  surface.append(header, progressTrack, video);
  dialog.appendChild(surface);

  const applyProgress = (progress?: VideoPopoutProgress) => {
    if (!progress) {
      progressTrack.hidden = true;
      statusText.textContent = "";
      return;
    }
    if (progress.status === "uploading") {
      progressTrack.hidden = false;
      progressTrack.dataset.state =
        progress.percent === null ? "indeterminate" : "determinate";
      const pct =
        progress.percent === null
          ? 35
          : Math.max(0, Math.min(100, progress.percent));
      progressFill.style.width = `${pct.toFixed(1)}%`;
      if (progress.percent === null) {
        progressTrack.removeAttribute("aria-valuenow");
        statusText.textContent = "Uploading…";
      } else {
        const rounded = Math.round(pct);
        progressTrack.setAttribute("aria-valuenow", String(rounded));
        statusText.textContent =
          rounded >= 100 ? "Finishing upload…" : `Uploading ${rounded}%`;
      }
    } else if (progress.status === "failed") {
      progressTrack.hidden = true;
      statusText.textContent = "Upload failed";
      statusText.dataset.state = "error";
    } else {
      progressTrack.hidden = true;
      statusText.textContent = "Uploaded";
      delete statusText.dataset.state;
    }
  };
  applyProgress(options.progress);

  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (activeDialog === dialog) activeDialog = null;
    if (activeCleanup === cleanup) activeCleanup = null;
    try {
      video.pause();
      video.removeAttribute("src");
      video.load();
    } catch {}
    if (dialog.open) dialog.close();
    dialog.remove();
    options.onClose?.();
  };

  closeBtn.addEventListener("click", cleanup);
  dialog.addEventListener("close", cleanup);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) cleanup();
  });

  document.body.appendChild(dialog);
  activeDialog = dialog;
  activeCleanup = cleanup;
  dialog.showModal();
  void video.play().catch(() => {});

  return {
    updateProgress: applyProgress,
    close: cleanup,
  };
}
