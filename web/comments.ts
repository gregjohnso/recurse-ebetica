// Guards staged Changes/Artifact comments on navigation and tab close. They
// exist only in-page until sent; Discard drops them, Keep stays put.
import { askToConfirm } from "./confirm-dialog.js";

interface CommentSource {
  count(): number;
  discard(): void;
  save?: () => void;
}

const sources = new Set<CommentSource>();

// Register a comment source. Returns an unregister fn.
export function registerCommentSource(src: CommentSource): () => void {
  sources.add(src);
  return () => sources.delete(src);
}

export function pendingCommentCount(): number {
  let n = 0;
  for (const s of sources) {
    try {
      n += s.count() || 0;
    } catch {}
  }
  return n;
}

/** 0 proceeds; otherwise false now, and Discard runs `discard` (drop, then retry). */
let asking = false;
export function confirmDiscard(n: number, discard: () => void): boolean {
  if (!n) return true;
  if (asking) return false;
  asking = true;
  void askToConfirm({
    title:
      n === 1 ? "Discard 1 unsent comment?" : `Discard ${n} unsent comments?`,
    keep: "Keep comments",
    confirm: "Discard",
  }).then((ok) => {
    asking = false;
    if (ok) discard();
  });
  return false;
}

function saveAll(): void {
  for (const s of sources) {
    try {
      s.save?.();
    } catch {}
  }
}

// Call before leaving the current session (opening a different agent).
// Comments stay saved per agent/document; any open draft editor is staged and
// closed cleanly without blocking navigation.
export function guardLeaveComments(_retry: () => void): boolean {
  saveAll();
  return true;
}

addEventListener("beforeunload", (e: BeforeUnloadEvent) => {
  if (pendingCommentCount() > 0) {
    e.preventDefault();
    e.returnValue = "";
  }
});
