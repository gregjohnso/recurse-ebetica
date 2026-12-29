// Cmd/Ctrl-drag (or touch hold-drag) box comments on figures in the normal chat.
// Crops the selected region into a staged composer attachment and appends its
// coordinates and comment to the main composer input.
import type { CommentBox } from "./artifacts/artifact-state.js";
import {
  commentBoxCoordinates,
  prepareCommentCrop,
  type PreparedCrop,
} from "./artifacts/comment-crops.js";
import { hasStagedAttachments, stageFileAttachment } from "./attachments.js";
import { autosize } from "./composer/index.js";
import { inputEl, scrollEl, sendEl } from "./dom.js";
import { isGuestMode, state } from "./state.js";

interface ThreadBoxDraft {
  frame: Element;
  mark: HTMLElement;
  box: CommentBox;
  crop: PreparedCrop;
  label: string;
  conversationId: string | null;
}

const popover = document.createElement("div");
popover.className = "menu form report-comment-popover thread-box-popover";
popover.setAttribute("role", "dialog");
popover.setAttribute("aria-labelledby", "thread-box-comment-label");
popover.hidden = true;

const labelEl = document.createElement("label");
labelEl.id = "thread-box-comment-label";
labelEl.htmlFor = "thread-box-comment-input";
labelEl.className = "sr-only";
labelEl.textContent = "Comment on selected area";

const input = document.createElement("textarea");
input.id = "thread-box-comment-input";
input.className = "text-field";
input.rows = 2;
input.placeholder = "Comment on selected area…";

const actions = document.createElement("div");
actions.className = "report-comment-popover-actions";

const cancelBtn = document.createElement("button");
cancelBtn.type = "button";
cancelBtn.className = "btn sm quiet report-comment-popover-cancel";
cancelBtn.textContent = "Cancel";

const submitBtn = document.createElement("button");
submitBtn.type = "button";
submitBtn.className = "btn sm primary report-comment-popover-submit";
submitBtn.textContent = "Comment";

actions.append(cancelBtn, submitBtn);
popover.append(labelEl, input, actions);
document.body.appendChild(popover);

let draft: ThreadBoxDraft | null = null;
let staging = false;
let boxCounter = 0;

function isSendShortcut(event: KeyboardEvent): boolean {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    event.key === "Enter" &&
    !event.isComposing &&
    !event.altKey &&
    !event.shiftKey &&
    (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  );
}

function imageLabel(frame: Element): string {
  const named = (frame as HTMLElement).dataset?.threadImageName?.trim();
  if (named) return named;
  const caption = frame
    .closest(".agent-attachment-item, .thread-image")
    ?.querySelector(".image-filename")
    ?.textContent?.trim();
  if (caption && caption !== "Image") return caption;
  const alt = frame.querySelector("img")?.alt?.replace(/\s+/g, " ").trim();
  return alt || "figure";
}

function positionPopover(): void {
  if (!draft) {
    popover.hidden = true;
    return;
  }
  if (!draft.mark.isConnected || !draft.frame.isConnected) {
    cancelThreadBoxComment();
    return;
  }
  const rect = draft.mark.getBoundingClientRect();
  if (!rect.width && !rect.height) {
    popover.hidden = true;
    return;
  }
  popover.hidden = false;
  const vv = window.visualViewport;
  const vpTop = vv ? vv.offsetTop : 0;
  const vpWidth = vv ? vv.width : innerWidth;
  const vpBottom = vv ? vv.offsetTop + vv.height : innerHeight;
  const width = popover.offsetWidth;
  const height = popover.offsetHeight;
  const coarse = matchMedia("(pointer: coarse)").matches;
  const left = coarse
    ? Math.max(8, Math.min((vpWidth - width) / 2, vpWidth - width - 8))
    : Math.max(8, Math.min(rect.right + 8, vpWidth - width - 8));
  const below = rect.bottom + 8;
  let top =
    below + height <= vpBottom - 8
      ? below
      : Math.min(rect.top, vpBottom) - height - 8;
  if (top < vpTop + 8) top = Math.max(vpTop + 8, vpBottom - height - 8);
  popover.style.left = `${left}px`;
  popover.style.top = `${top}px`;
}

export function cancelThreadBoxComment(): void {
  if (!draft && popover.hidden) return;
  draft?.mark.remove();
  draft?.crop.release();
  draft = null;
  staging = false;
  popover.hidden = true;
  input.value = "";
  submitBtn.disabled = false;
  cancelBtn.disabled = false;
}

export function closeThreadBoxComment(): boolean {
  if (popover.hidden && !draft) return false;
  cancelThreadBoxComment();
  return true;
}

function appendBoxCommentToComposer(
  boxNumber: number,
  label: string,
  coords: string,
  filename: string | null,
  comment: string,
): void {
  const attached = filename
    ? `, attached as ${filename}`
    : " (crop unavailable; coordinates only)";
  const header = `- box ${boxNumber} (${label}, ${coords}${attached}):`;
  const block = comment ? `${header}\n${comment}` : `${header}\n`;
  const existing = inputEl.value.trimEnd();
  inputEl.value = existing ? `${existing}\n\n${block}` : block;
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  autosize();
}

async function commitThreadBoxComment(sendNow: boolean): Promise<void> {
  if (!draft || staging) return;
  const current = draft;
  const comment = input.value.trim();
  staging = true;
  submitBtn.disabled = true;
  cancelBtn.disabled = true;
  try {
    if (!inputEl.value.trim() && !hasStagedAttachments()) boxCounter = 0;
    const boxNumber = ++boxCounter;
    const stem =
      current.label
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 80) || "figure";
    const filename = `${stem}-box-${boxNumber}.jpg`;
    const coords = commentBoxCoordinates(current.box, current.crop.pixels);
    let uploadPromise: Promise<boolean> | null = null;
    let attachedFilename: string | null = null;
    try {
      const blob = await current.crop.prepare();
      if (draft !== current) return;
      const file = new File([blob], filename, {
        type: blob.type || "image/jpeg",
      });
      const staged = stageFileAttachment(file);
      if (staged.ok) {
        attachedFilename = filename;
        uploadPromise = staged.uploaded;
      }
    } catch {
      attachedFilename = null;
    }
    if (draft !== current) return;
    appendBoxCommentToComposer(
      boxNumber,
      current.label,
      coords,
      attachedFilename,
      comment,
    );
    cancelThreadBoxComment();
    if (sendNow && comment) {
      const uploaded = uploadPromise ? await uploadPromise : true;
      if (
        uploaded &&
        state.selectedId === current.conversationId &&
        !sendEl.disabled
      ) {
        sendEl.click();
        return;
      }
    }
    if (!comment || sendNow) {
      inputEl.focus();
      const end = inputEl.value.length;
      inputEl.setSelectionRange(end, end);
    }
  } finally {
    staging = false;
    submitBtn.disabled = false;
    cancelBtn.disabled = false;
  }
}

/** Offer the floating comment popover for a box drawn on a normal-chat figure. */
export function offerThreadBoxComment(
  frame: Element,
  mark: HTMLElement,
  box: CommentBox,
): void {
  if (isGuestMode() && !document.documentElement.hasAttribute("data-embed")) {
    mark.remove();
    return;
  }
  cancelThreadBoxComment();
  draft = {
    frame,
    mark,
    box,
    crop: prepareCommentCrop(frame, box),
    label: imageLabel(frame),
    conversationId: state.selectedId,
  };
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  submitBtn.title = `Add to message (${mac ? "⌘" : "Ctrl"}+Enter to send)`;
  positionPopover();
  input.focus({ preventScroll: true });
}

cancelBtn.addEventListener("click", () => cancelThreadBoxComment());
submitBtn.addEventListener("click", () => void commitThreadBoxComment(false));
input.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancelThreadBoxComment();
    return;
  }
  if (isSendShortcut(event)) {
    event.preventDefault();
    event.stopPropagation();
    void commitThreadBoxComment(true);
  }
});

document.addEventListener(
  "pointerdown",
  (event) => {
    if (!draft || popover.hidden) return;
    const target = event.target as Node | null;
    if (target && popover.contains(target)) return;
    if (!input.value.trim()) cancelThreadBoxComment();
  },
  true,
);

scrollEl.addEventListener("scroll", () => {
  if (draft && !popover.hidden) positionPopover();
});
window.addEventListener("resize", () => {
  if (draft && !popover.hidden) positionPopover();
});
document.addEventListener("recurse:composer-state-restored", () => {
  cancelThreadBoxComment();
});
