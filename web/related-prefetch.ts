// Plans capped warming only for changed parents/siblings/children. Work stays
// O(neighbours), not tree size: exclude selection/in-flight reads and cooldown
// hits; each poll issues only a few background requests.
import type { TreeNode } from "./types.js";

const RELATED_LIMIT = 12;
const PREFETCH_PER_POLL = 4;
const PREFETCH_COOLDOWN_MS = 2000;

function updatedAt(node: TreeNode | undefined): number {
  return node?.updated || 0;
}

/** The selection's parent, then its siblings and children, freshest first. */
function relatedIds(
  nodes: Record<string, TreeNode>,
  selectedId: string,
  limit = RELATED_LIMIT,
): string[] {
  const selected = nodes[selectedId];
  if (!selected) return [];
  const ordered: string[] = [];
  if (selected.parent && nodes[selected.parent]) ordered.push(selected.parent);
  const neighbours = Object.values(nodes).filter(
    (node) =>
      node.id !== selectedId &&
      node.id !== selected.parent &&
      (node.parent === selectedId || node.parent === selected.parent),
  );
  neighbours.sort((a, b) => updatedAt(b) - updatedAt(a));
  for (const node of neighbours) ordered.push(node.id);
  return ordered.slice(0, limit);
}

/** Unread agents (top-level/user-controlled first), then related neighbours. */
function candidateIds(
  nodes: Record<string, TreeNode>,
  selectedId: string,
  limit = RELATED_LIMIT,
): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>([selectedId]);
  const unread = Object.values(nodes)
    .filter((node) => node.unread === true && !seen.has(node.id))
    .sort((a, b) => {
      const aPrimary = !a.parent || a.taken_over || a.muted ? 1 : 0;
      const bPrimary = !b.parent || b.taken_over || b.muted ? 1 : 0;
      return bPrimary - aPrimary || updatedAt(b) - updatedAt(a);
    });
  for (const node of unread) {
    seen.add(node.id);
    ordered.push(node.id);
  }
  for (const id of relatedIds(nodes, selectedId, limit)) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered.slice(0, limit);
}

// The unread and related agents to re-read after this tree poll: those whose
// server-side `updated` stamp moved, that became unread, or that just appeared,
// minus the selection itself, anything already being fetched, and cooldown hits.
export function prefetchPlan(
  previousNodes: Record<string, TreeNode>,
  nextNodes: Record<string, TreeNode>,
  selectedId: string,
  inFlight: ReadonlySet<string>,
  lastFetched: Readonly<Record<string, number>>,
  now: number,
  perPoll = PREFETCH_PER_POLL,
): string[] {
  const plan: string[] = [];
  for (const id of candidateIds(nextNodes, selectedId)) {
    if (plan.length >= perPoll) break;
    if (id === selectedId || inFlight.has(id)) continue;
    const previous = previousNodes[id];
    const next = nextNodes[id];
    const fetchedAt = lastFetched[id];
    const newlyUnread = Boolean(next?.unread && !previous?.unread);
    const coldUnread = Boolean(next?.unread && fetchedAt === undefined);
    if (
      previous &&
      updatedAt(previous) === updatedAt(next) &&
      !newlyUnread &&
      !coldUnread
    )
      continue;
    if (fetchedAt !== undefined && now - fetchedAt < PREFETCH_COOLDOWN_MS)
      continue;
    plan.push(id);
  }
  return plan;
}
