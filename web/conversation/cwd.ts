// The directory beside the conversation title reads best-effort after the
// conversation paints and never delays it.
import { backendFor } from "../backends/backend.js";
import { $ } from "../dom.js";
import { state } from "../state.js";
import type { Conversation } from "../types.js";

const line = $("#conv-cwd");
let shownId: string | null = null;
let shownKey: string | null = null;
let request = 0;

function shortCwd(cwd: string): string {
  return cwd.replace(/^\/(?:mnt\/[^/]+\/)?home\/[^/]+|^\/Users\/[^/]+/, "~");
}

function paintCwd(cwd: string): void {
  if (!line) return;
  if (!cwd) {
    line.hidden = true;
    line.textContent = "";
    return;
  }
  // Invariant: The line is right-to-left so a long path loses its start,
  // not its end; the left-to-right span keeps the path itself in order.
  const path = document.createElement("span");
  path.dir = "ltr";
  path.textContent = shortCwd(cwd);
  line.replaceChildren(path);
  line.title = cwd;
  line.setAttribute("aria-label", `Working directory: ${cwd}`);
  line.hidden = false;
}

/** Show the agent's directory; drafts and empty views pass null. */
export function showConversationCwd(conv: Conversation | null): void {
  if (!line) return;
  if (!conv) {
    shownId = shownKey = null;
    request++;
    paintCwd("");
    return;
  }
  // Invariant: An agent can change directory during or after a turn; reread
  // when its message count, run, status, or updated stamp moves, and keep the
  // last path meanwhile.
  const node = state.nodes[conv.id];
  const fallback = node?.cwd || node?.workdir || "";
  const key = `${conv.msg_count}:${conv.active_run ?? ""}:${conv.status}:${node?.updated ?? ""}:${fallback}`;
  if (conv.id === shownId && key === shownKey) return;
  if (conv.id !== shownId) paintCwd(fallback);
  shownId = conv.id;
  shownKey = key;
  const mine = ++request;
  void backendFor(conv.id)
    .api(`/api/conversations/${encodeURIComponent(conv.id)}/tree`, {
      cache: "no-store",
    })
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
    .then((body: { root?: unknown } | null) => {
      if (mine !== request) return;
      const liveRoot = typeof body?.root === "string" ? body.root : "";
      if (liveRoot) {
        window.dispatchEvent(
          new CustomEvent("recurse:cwd-changed", {
            detail: { cid: conv.id, root: liveRoot },
          }),
        );
        paintCwd(liveRoot);
        return;
      }
      // Invariant: Keep the last authoritative chdir path on a transient read
      // failure instead of reverting to the initial workdir fallback.
      if (line.hidden && fallback) paintCwd(fallback);
    });
}
