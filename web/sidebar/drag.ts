/** Desktop tree dragging chooses a parent, or moves roots across Pinned/Inbox/Archive. */
import { listEl } from "../dom.js";
import { state, DRAFT } from "../state.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { canDrop, reparentValidity } from "../reparent.js";
import type { Action } from "../../src/sidebar_script/index.js";
import { runAction } from "./actions.js";
import { shownTags } from "./tag-state.js";

type SectionDropKind = "pinned" | "inbox" | "archive";

const SECTION_ACTIONS: Record<SectionDropKind, Action> = {
  pinned: {
    label: "Pin",
    icon: "pin",
    ids: [],
    set: ["pinned"],
    clear: ["archived", "snoozed"],
  },
  inbox: {
    label: "Move to Inbox",
    icon: "unpin",
    ids: [],
    set: [],
    clear: ["pinned", "archived", "snoozed"],
  },
  archive: {
    label: "Archive",
    icon: "archive",
    ids: [],
    set: ["archived"],
    clear: ["pinned", "snoozed"],
  },
};

const SECTION_NAME_TO_KIND: Record<string, SectionDropKind> = {
  Pinned: "pinned",
  Inbox: "inbox",
  Active: "inbox",
  Archive: "archive",
};

let sourceId: string | null = null;
export const isDraggingAgent = (): boolean => sourceId !== null;

function sectionKindOfHeader(
  header: HTMLElement | null,
): SectionDropKind | null {
  const name = header?.dataset.section;
  return name ? (SECTION_NAME_TO_KIND[name] ?? null) : null;
}

function sectionKindOfRow(row: HTMLElement): SectionDropKind | null {
  let cursor = row.previousElementSibling;
  while (cursor) {
    if (cursor.classList.contains("tree-section-header"))
      return sectionKindOfHeader(cursor as HTMLElement);
    cursor = cursor.previousElementSibling;
  }
  return null;
}

function currentSectionKind(id: string): SectionDropKind | null {
  const node = state.nodes[id];
  if (!node || node.parent) return null;
  const tags = shownTags(id, Date.now() / 1000);
  const archived =
    Boolean(tags.snoozed) ||
    Boolean(tags.archived && tags.archived.at > (node.replied_at ?? 0));
  if (archived) return "archive";
  return tags.pinned ? "pinned" : "inbox";
}

type DropTarget =
  | { kind: "section-header"; section: SectionDropKind; element: HTMLElement }
  | {
      kind: "section-edge";
      section: SectionDropKind;
      row: HTMLElement;
      edge: "top" | "bottom";
    }
  | {
      kind: "reparent";
      row: HTMLElement;
      parent: string | null;
      edge: "top" | "bottom" | null;
    };

/** Keep gesture highlights outside keyed rendering until the drag ends. */
export function initAgentDrag(
  blocked: () => boolean,
  repaint: () => void,
  move: (source: string, parent: string | null) => void,
): void {
  const rowOf = (event: DragEvent) =>
    (event.target as Element | null)?.closest<HTMLElement>(".agent[data-id]");
  const sectionHeaderOf = (event: DragEvent) =>
    (event.target as Element | null)?.closest<HTMLElement>(
      ".tree-section-header[data-section]",
    );
  const clear = () => {
    for (const row of listEl.querySelectorAll(
      ".drop-ok, .drop-bad, .drop-between",
    ))
      row.classList.remove("drop-ok", "drop-bad", "drop-between");
    listEl.querySelector(".agent-drop-line")?.remove();
  };
  const end = () => {
    clear();
    listEl.querySelector(".drag-source")?.classList.remove("drag-source");
    const active = sourceId !== null;
    sourceId = null;
    if (active) repaint();
  };
  const destination = (event: DragEvent): DropTarget | null => {
    const header = sectionHeaderOf(event) ?? null;
    const headerSection = sectionKindOfHeader(header);
    if (header && headerSection)
      return {
        kind: "section-header",
        section: headerSection,
        element: header,
      };
    const row =
      rowOf(event) ??
      (event.target === listEl
        ? Array.from(
            listEl.querySelectorAll<HTMLElement>(".agent[data-id]"),
          ).find((candidate) => {
            const box = candidate.getBoundingClientRect();
            return (
              Math.min(
                Math.abs(event.clientY - box.top),
                Math.abs(event.clientY - box.bottom),
              ) <= 2
            );
          })
        : undefined);
    const node = row?.dataset.id ? state.nodes[row.dataset.id] : undefined;
    if (!row || !node || parseConversationId(node.id).label) return null;
    const box = row.getBoundingClientRect();
    const edge =
      event.clientY <= box.top + 6
        ? "top"
        : event.clientY >= box.bottom - 6
          ? "bottom"
          : null;
    if (edge && !node.parent) {
      const rowSection = sectionKindOfRow(row);
      if (rowSection)
        return { kind: "section-edge", section: rowSection, row, edge };
    }
    return {
      kind: "reparent",
      row,
      parent: edge ? node.parent : node.id,
      edge,
    };
  };
  listEl.addEventListener("dragstart", (event: DragEvent) => {
    const row = rowOf(event);
    const id = row?.dataset.id;
    if (
      !id ||
      id === DRAFT ||
      !state.nodes[id] ||
      parseConversationId(id).label ||
      blocked()
    ) {
      event.preventDefault();
      return;
    }
    sourceId = id;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", id);
    }
    row!.classList.add("drag-source");
  });
  listEl.addEventListener("dragover", (event: DragEvent) => {
    if (!sourceId) return;
    clear();
    const target = destination(event);
    if (!target) return;
    if (target.kind === "section-header") {
      if (currentSectionKind(sourceId) === target.section) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      target.element.classList.add("drop-ok");
      return;
    }
    if (target.kind === "section-edge") {
      if (currentSectionKind(sourceId) === target.section) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      target.row.classList.add("drop-between");
      const line = document.createElement("div");
      line.className = "agent-drop-line";
      line.style.setProperty(target.edge, "-2px");
      line.style.left = `${target.row.querySelector<HTMLElement>(".row1")!.offsetLeft}px`;
      target.row.append(line);
      return;
    }
    const { row, parent, edge } = target;
    const reason = reparentValidity(state.nodes, sourceId, parent);
    if (canDrop(state.nodes, sourceId, parent)) {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    } else if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    if (reason === "noop") return;
    if (edge) {
      row.classList.add("drop-between");
      const line = document.createElement("div");
      line.className = "agent-drop-line";
      line.classList.toggle("invalid", reason !== "ok");
      line.style.setProperty(edge, "-2px");
      line.style.left = `${row.querySelector<HTMLElement>(".row1")!.offsetLeft}px`;
      row.append(line);
    } else row.classList.add(reason === "ok" ? "drop-ok" : "drop-bad");
  });
  listEl.addEventListener("dragleave", (event: DragEvent) => {
    if (!listEl.contains(event.relatedTarget as Node | null)) clear();
  });
  listEl.addEventListener("drop", (event: DragEvent) => {
    event.preventDefault();
    const source = sourceId;
    const target = destination(event);
    end();
    if (!source || !target) return;
    if (target.kind === "section-header" || target.kind === "section-edge") {
      if (currentSectionKind(source) === target.section) return;
      if (state.nodes[source]?.parent) move(source, null);
      const anchor =
        target.kind === "section-header"
          ? target.element.getBoundingClientRect()
          : target.row.getBoundingClientRect();
      void runAction(SECTION_ACTIONS[target.section], [source], anchor);
      return;
    }
    move(source, target.parent);
  });
  listEl.addEventListener("dragend", end);
}
