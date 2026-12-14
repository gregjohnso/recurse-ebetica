// File-tab keys, availability probes and prepared previews for Explorer.
import { html, render } from "lit";
import { DRAFT } from "../state.js";
import { syncPanes } from "../panes.js";
import {
  currentCommentKey,
  pendingFor,
  type CommentPane,
} from "../artifacts/index.js";
import { decodeFileTabKey, registerFileTabSource } from "../panes/index.js";
import { ATTACHMENT_FILE_ICON } from "../icons.js";
import type { PaneContext, PaneNavigation } from "../types.js";
import type { ExplorerPreview } from "../../src/web/explorer_io.js";
import { focusBrowser, inlineFileIsOpen, MAX_ROWS } from "./browser.js";
import { absolutePath, read } from "./io.js";
import {
  backToFiles,
  guardViewerClose,
  leaveViewer,
  navigateFile,
  phone,
  seedTab,
  viewerAt,
  viewerCache,
  viewerFor,
  visiblePath,
} from "./viewer.js";

const WARM_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
const warmPreviews = new Map<
  string,
  { preview: ExplorerPreview; touchedAt: number }
>();

function navigate(element: HTMLElement, command: PaneNavigation): boolean {
  const view = viewerAt(element);
  if (!view || view.disposed || phone.matches) return false;
  if (command === "filter" || command === "back") {
    backToFiles(view);
    focusBrowser(command, view.file);
    return true;
  }
  return navigateFile(view, command);
}

registerFileTabSource("explorer", (key, id) => {
  const parts = decodeFileTabKey(key, 2);
  if (!parts) return null;
  const [root, path] = parts as [string, string];
  if (
    !/^(\/|[A-Za-z]:[\\/])/.test(root) ||
    path.startsWith("/") ||
    path.split("/").some((part) => !part || part === "." || part === "..") ||
    path.includes("\\")
  )
    return null;
  type Prepared = {
    cid: string;
    controller: AbortController;
    preview?: ExplorerPreview;
    exists?: boolean;
  };
  let prepared: Prepared | undefined;
  let paths = [path];
  const showingStatus = new WeakSet<HTMLElement>();
  const release = (): void => {
    prepared?.controller.abort();
    prepared = undefined;
  };
  const paintTab = (element: HTMLElement, ctx: PaneContext): void => {
    const current = prepared?.cid === ctx.agentId ? prepared : undefined;
    if (!current?.exists || !current.preview) {
      showingStatus.add(element);
      render(
        html`<p class="explorer-status" role="status">
          ${current?.exists === false ? "File unavailable." : "Loading file…"}
        </p>`,
        element,
      );
      return;
    }
    showingStatus.delete(element);
    const preview = current.preview;
    const view = viewerFor(element, ctx.agentId, {
      root: () => root,
      tabId: id,
    });
    seedTab(view, path, paths, preview);
  };
  return {
    id,
    title: visiblePath(path.split("/").at(-1)!),
    icon: ATTACHMENT_FILE_ICON,
    navigate,
    cache: {
      ...viewerCache,
      key({ agentId }) {
        return agentId && agentId !== DRAFT ? agentId : null;
      },
    },
    leave: leaveViewer,
    release,
    guardClose: guardViewerClose,
    visit(agentId) {
      if (prepared && prepared.cid !== agentId) release();
    },
    prepare(value) {
      const seed = value as {
        cid: string;
        preview: ExplorerPreview;
        paths: string[];
      };
      if (
        !seed?.cid ||
        seed.preview?.root !== root ||
        seed.preview.path !== path
      )
        return;
      release();
      paths = seed.paths.slice(0, MAX_ROWS);
      warmPreviews.set(`${seed.cid}\n${root}\n${path}`, {
        preview: seed.preview,
        touchedAt: Date.now(),
      });
      prepared = {
        cid: seed.cid,
        controller: new AbortController(),
        preview: seed.preview,
        exists: true,
      };
    },
    available(ctx: PaneContext) {
      if (ctx.agentId === DRAFT || !ctx.node) return false;
      if (inlineFileIsOpen(ctx.agentId, path, root)) return false;
      if (!prepared || prepared.cid !== ctx.agentId) {
        release();
        const warmKey = `${ctx.agentId}\n${root}\n${path}`;
        const cached = warmPreviews.get(warmKey);
        const fresh =
          cached && Date.now() - cached.touchedAt <= WARM_PREVIEW_TTL_MS
            ? cached
            : null;
        if (cached && !fresh) warmPreviews.delete(warmKey);
        const attempt: Prepared = {
          cid: ctx.agentId,
          controller: new AbortController(),
          preview: fresh?.preview,
          exists: fresh ? true : undefined,
        };
        prepared = attempt;
        const url = `/api/conversations/${encodeURIComponent(ctx.agentId)}/tree/file?${new URLSearchParams({ path: absolutePath(root, path) })}`;
        void read<ExplorerPreview>(ctx.agentId, url, attempt.controller.signal)
          .then((preview) => {
            if (prepared !== attempt || attempt.controller.signal.aborted)
              return;
            attempt.preview = preview;
            attempt.exists =
              preview.root === root &&
              preview.path === path &&
              preview.kind !== "missing";
            if (attempt.exists)
              warmPreviews.set(warmKey, { preview, touchedAt: Date.now() });
            else warmPreviews.delete(warmKey);
          })
          .catch(() => {
            if (prepared === attempt && !fresh) attempt.exists = false;
          })
          .finally(() => {
            if (prepared === attempt && !attempt.controller.signal.aborted)
              syncPanes();
          });
      }
      return prepared.exists;
    },
    render: paintTab,
    refresh(element, ctx) {
      // Keep a retained viewer's source, comments and preview mode on reopen,
      // holding the reviewed version while comments are staged so their version
      // stays submittable, and refreshing when idle with a newer disk version.
      const currentVersion = viewerAt(element)?.preview?.version;
      const nextVersion =
        prepared?.cid === ctx.agentId ? prepared.preview?.version : undefined;
      const commentPane = element as CommentPane;
      const holdingComments =
        !!commentPane._rs && pendingFor(currentCommentKey(commentPane)) > 0;
      if (
        showingStatus.has(element) ||
        (prepared?.cid === ctx.agentId && prepared.exists === false) ||
        (!holdingComments &&
          nextVersion !== undefined &&
          nextVersion !== currentVersion)
      )
        paintTab(element, ctx);
    },
  };
});
