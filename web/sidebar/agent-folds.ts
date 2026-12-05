// Browser-local agent folds survive reloads and server restarts.
// l/Right keeps selected children open; opening another row is temporary.
// Restore drops unversioned opens once, keeping the saved h/Left fold.
// Saved ids are capped; authoritative home reads prune deleted agents.
import { parseConversationId } from "../backends/conversation-id/index.js";
import { sharedTrees } from "../shared-trees.js";
import { embedded, state } from "../state.js";

const KEY = "recurse.sidebarAgentFolds";
const MAX_ENTRIES = 500;
const MAX_ID_LENGTH = 512;

function isId(value: unknown): value is string {
  if (typeof value !== "string" || !value || value.length > MAX_ID_LENGTH)
    return false;
  try {
    parseConversationId(value);
    return true;
  } catch {
    return false;
  }
}

function load(): {
  open: string[];
  collapsed: string | null;
  folded: string[];
} {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) || "null");
    if (saved && typeof saved === "object") {
      const { version, open, collapsed, folded } = saved as Record<
        string,
        unknown
      >;
      const collapsedId = isId(collapsed) ? collapsed : null;
      const foldedList = Array.isArray(folded)
        ? [...new Set(folded.filter(isId))].slice(-MAX_ENTRIES)
        : collapsedId
          ? [collapsedId]
          : [];
      const foldedSet = new Set(foldedList);
      return {
        open:
          version === 2 && Array.isArray(open)
            ? [...new Set(open.filter(isId))]
                .filter((id) => !foldedSet.has(id))
                .slice(-MAX_ENTRIES)
            : [],
        collapsed: collapsedId,
        folded: foldedList,
      };
    }
  } catch {}
  return { open: [], collapsed: null, folded: [] };
}

const saved = load();
/** Agents opened with l/Right, least recently opened first. */
export const keptOpen: ReadonlySet<string> = new Set(saved.open);
const kept = keptOpen as Set<string>;
let collapsed = saved.collapsed;
const manualCollapsed = new Set<string>(saved.folded);
let restoring = true;

function save(): void {
  if (embedded) return;
  for (const old of kept) {
    if (kept.size + manualCollapsed.size <= MAX_ENTRIES) break;
    kept.delete(old);
  }
  for (const old of manualCollapsed) {
    if (manualCollapsed.size <= MAX_ENTRIES) break;
    manualCollapsed.delete(old);
  }
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        version: 2,
        open: [...kept],
        collapsed,
        folded: [...manualCollapsed],
      }),
    );
  } catch {}
}
save();

/** The open agent folded with h/Left, if any. */
export const collapsedAgent = (): string | null => collapsed;

/** All manually folded agents as a projection set. */
export function foldedAgents(): Set<string> | undefined {
  return manualCollapsed.size ? new Set(manualCollapsed) : undefined;
}

export function keepSubagentsOpen(id: string, force = false): void {
  if (
    (!force && id !== state.selectedId) ||
    !Object.values(state.nodes).some((node) => node.parent === id)
  )
    return;
  manualCollapsed.delete(id);
  if (collapsed === id) collapsed = null;
  kept.delete(id);
  kept.add(id);
  save();
}

export function foldAgent(id: string): void {
  manualCollapsed.add(id);
  if (id === state.selectedId) collapsed = id;
  kept.delete(id);
  save();
}

export function unfoldAgent(id?: string): void {
  if (id !== undefined) {
    const removed = manualCollapsed.delete(id);
    if (collapsed === id) collapsed = null;
    if (removed) save();
    return;
  }
  if (collapsed === null) return;
  manualCollapsed.delete(collapsed);
  collapsed = null;
  save();
}

/** Unfold on selection changes, preserving the restored selection at boot. */
export function noteSelection(id: string): void {
  const keep = restoring && collapsed === id;
  restoring = false;
  if (!keep && collapsed !== null && collapsed !== id) {
    collapsed = null;
    save();
  }
}

addEventListener("recurse:tree-authoritative", () => {
  // Invariant: Only an unfiltered home tree proves a home agent is gone.
  if (sharedTrees !== null || embedded) return;
  const gone = (id: string) =>
    !parseConversationId(id).label && !state.nodes[id];
  const before = kept.size + manualCollapsed.size + (collapsed ? 1 : 0);
  for (const id of kept) if (gone(id)) kept.delete(id);
  for (const id of manualCollapsed) if (gone(id)) manualCollapsed.delete(id);
  if (collapsed && gone(collapsed)) collapsed = null;
  if (kept.size + manualCollapsed.size + (collapsed ? 1 : 0) !== before) save();
});
