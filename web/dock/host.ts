// Desktop docking for the chat and side panels, built on dockview, which owns
// tabs, close buttons, drag and drop, split sizing and serialization. This
// adapts it: panels show elements panes.ts supplies, moved keeping focus and
// scroll; layouts save and restore per conversation. Phones never load it.
import {
  createDockview,
  type DockviewApi,
  type IDockviewPanel,
  type SerializedDockview,
  themeAbyssSpaced,
} from "dockview";
import { MAX_DOCK_SPOTS } from "./layout.js";

export type DockLayout = SerializedDockview;

export type DockSpot = {
  /** The panel whose window a closed panel last sat beside or within. */
  ref: string;
  direction: "left" | "right" | "above" | "below" | "within";
  /** Its tab position, for `within`. */
  index?: number;
  /** Its window's width (left/right) or height (above/below), in pixels. */
  size?: number;
};
export type DockSpots = Record<string, DockSpot>;

export interface DockPanelSpec {
  id: string;
  title: string;
  tooltip?: string;
  /** Its content stays in the page while layouts are swapped. */
  keep?: boolean;
}

export interface DockPlacement {
  /** Add without making it the visible tab of its group. */
  background?: boolean;
  /** Join the group showing this panel, as a new tab. */
  withPanel?: string;
  /** Open in a new window to the right of this panel's group instead. */
  rightOf?: string;
}

export interface DockCallbacks {
  /** The element panel `id` shows; called when dockview creates the panel. */
  element(id: string): HTMLElement | null;
  /** The user closed panel `id` from its tab. */
  closed(id: string): void;
  /** Which panels are visible changed. */
  changed(): void;
  /** SVG markup shown before panel `id`'s tab title. */
  icon(id: string): string;
}

export interface DockHost {
  show(spec: DockPanelSpec, placement?: DockPlacement): void;
  remove(id: string): void;
  has(id: string): boolean;
  visible(id: string): boolean;
  active(): string | null;
  ids(): string[];
  /** The most recently active panel that passes `test`. */
  lastActive(test: (id: string) => boolean): string | undefined;
  /** The active panel of the right-most (then top-most) window. */
  rightmost(): string | undefined;
  save(): DockLayout;
  /** Where each panel closed this visit last sat, for reopening there. */
  spots(): DockSpots;
  restore(layout: DockLayout | null, spots?: DockSpots): void;
  dispose(): void;
}

type DockGroup = DockviewApi["groups"][number];

/** The windows touching `gone` on each side: [before, after, vertical]. It
 * was stacked in a column when a window of exactly its width sits above or
 * below it; otherwise its neighbours are the windows to its left and right. */
function adjacent(
  gone: DOMRect,
  sizes: Map<DockGroup, DOMRect>,
  removed: DockGroup,
  gap: number,
): [DockGroup[], DockGroup[], boolean] {
  const near = (a: number, b: number) => Math.abs(a - b) < 2;
  const meets = (end: number, start: number) => near(start - end, gap);
  const rects = [...sizes].filter(([group]) => group !== removed);
  const touching = (test: (rect: DOMRect) => boolean) =>
    rects.filter(([, rect]) => test(rect)).map(([group]) => group);
  const column = (rect: DOMRect) =>
    near(rect.left, gone.left) && near(rect.right, gone.right);
  const row = (rect: DOMRect) =>
    rect.top < gone.bottom - 1 && rect.bottom > gone.top + 1;
  const above = touching((r) => meets(r.bottom, gone.top) && column(r));
  const below = touching((r) => meets(gone.bottom, r.top) && column(r));
  if (above.length || below.length) return [above, below, true];
  return [
    touching((r) => meets(r.right, gone.left) && row(r)),
    touching((r) => meets(gone.right, r.left) && row(r)),
    false,
  ];
}

/** The gutter between windows (style.css's --dock-gutter), in pixels. */
function gutterPx(container: HTMLElement): number {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;width:var(--dock-gutter)";
  container.append(probe);
  const width = probe.getBoundingClientRect().width;
  probe.remove();
  return width;
}

/** Move `child` into `parent`, keeping its focus, caret and scroll offsets. */
function adopt(parent: HTMLElement, child: HTMLElement): void {
  if (child.parentElement === parent) return;
  const scrollers = [child, ...child.querySelectorAll<HTMLElement>("*")]
    .filter((element) => element.scrollTop || element.scrollLeft)
    .map(
      (element) => [element, element.scrollTop, element.scrollLeft] as const,
    );
  const active = document.activeElement;
  const focused =
    active instanceof HTMLElement && child.contains(active) ? active : null;
  const field =
    focused instanceof HTMLTextAreaElement ||
    focused instanceof HTMLInputElement
      ? focused
      : null;
  const caret = field ? [field.selectionStart, field.selectionEnd] : null;
  const move = (parent as { moveBefore?: (node: Node, next: null) => void })
    .moveBefore;
  try {
    if (!move || !child.isConnected || !parent.isConnected) throw Error();
    move.call(parent, child, null);
  } catch {
    parent.append(child);
  }
  for (const [element, top, left] of scrollers) {
    element.scrollTop = top;
    element.scrollLeft = left;
  }
  if (focused && document.activeElement !== focused) {
    focused.focus({ preventScroll: true });
    if (field && caret && caret[0] !== null)
      field.setSelectionRange(caret[0], caret[1]);
  }
}

/** Where `panel` sits now, relative to a tab or window that would stay. */
function spotOf(
  panel: IDockviewPanel,
  groups: readonly DockGroup[],
  gap: number,
): DockSpot | undefined {
  const group = panel.group;
  const tabs = group.panels;
  if (tabs.length > 1) {
    const index = tabs.indexOf(panel);
    const ref = (tabs[index - 1] ?? tabs[index + 1])!;
    return { ref: ref.id, direction: "within", index };
  }
  const box = group.element.getBoundingClientRect();
  const near = (a: number, b: number) => Math.abs(a - b) < 2;
  const overlap = (a0: number, a1: number, b0: number, b1: number) =>
    Math.min(a1, b1) - Math.max(a0, b0);
  let best: { spot: DockSpot; shared: number } | undefined;
  for (const other of groups) {
    const ref = other.activePanel?.id;
    if (other === group || !ref) continue;
    const r = other.element.getBoundingClientRect();
    const across = overlap(r.top, r.bottom, box.top, box.bottom);
    const along = overlap(r.left, r.right, box.left, box.right);
    const sides: [boolean, DockSpot["direction"], number, number][] = [
      [near(r.right + gap, box.left), "right", across, box.width],
      [near(box.right + gap, r.left), "left", across, box.width],
      [near(r.bottom + gap, box.top), "below", along, box.height],
      [near(box.bottom + gap, r.top), "above", along, box.height],
    ];
    for (const [touches, direction, shared, size] of sides)
      if (touches && shared > 1 && (!best || shared > best.shared))
        best = { spot: { ref, direction, size: Math.round(size) }, shared };
  }
  return best?.spot;
}

let styles: Promise<void> | null = null;
/** Load dockview's stylesheet; the dock is built once it applies. */
export function loadDockStyles(): Promise<void> {
  styles ??= new Promise((resolve) => {
    const link = document.createElement("link");
    link.id = "dockview-css";
    link.rel = "stylesheet";
    link.href = "/static/dockview.css";
    link.onload = link.onerror = () => resolve();
    document.head.append(link);
  });
  return styles;
}

export function createDockHost(
  container: HTMLElement,
  callbacks: DockCallbacks,
): DockHost {
  let quiet = 0;
  // Invariant: Spots are noted for open panels as the layout changes, and
  // kept for a panel once it closes, so reopening it returns it there.
  let spots = new Map<string, DockSpot>();
  const live = new Map<string, DockSpot>();
  const remember = (id: string, spot: DockSpot): void => {
    spots.delete(id);
    spots.set(id, spot);
    for (const old of spots.keys())
      if (spots.size > MAX_DOCK_SPOTS) spots.delete(old);
  };
  const tooltips = new Map<string, string>();
  const kept = new Set<string>();
  let recent: string[] = [];
  // Invariant: Content is placed once dockview has put a panel in the page,
  // so moves keep focus and scroll; kept content parks in the page meanwhile.
  const pending = new Map<HTMLElement, string>();
  let placing = 0;
  let waited = 0;
  const place = (): void => {
    for (const [element, id] of pending) {
      if (!element.isConnected) continue;
      // Invariant: Kept content (the chat) moves once its panel is laid out,
      // so it never shows squeezed; a panel that stays hidden gets it anyway.
      if (kept.has(id) && !element.getBoundingClientRect().width && waited < 30)
        continue;
      pending.delete(element);
      const content = callbacks.element(id);
      if (content) adopt(element, content);
    }
    if (!pending.size) waited = 0;
    else if (!placing)
      placing = requestAnimationFrame(() => {
        placing = 0;
        waited++;
        place();
      });
  };
  const parking = document.createElement("div");
  parking.className = "dock-parking";
  container.after(parking);
  const gutter = (): number => gutterPx(container);
  const api = createDockview(container, {
    theme: {
      ...themeAbyssSpaced,
      gap: 0,
      dndOverlayBorder: "1px solid var(--dv-drag-over-border-color)",
    },
    disableFloatingGroups: true,
    defaultRenderer: "always",
    createComponent: () => {
      const element = document.createElement("div");
      element.className = "dock-panel";
      return {
        element,
        init: (parameters) => {
          pending.set(element, parameters.api.id);
          place();
        },
      };
    },
  });
  // Invariant: The grid follows its container in the same frame, so tab
  // strips and panel contents never show different sizes.
  const sizer = new ResizeObserver(() =>
    api.layout(container.clientWidth, container.clientHeight, true),
  );
  sizer.observe(container);
  const label = (panel: IDockviewPanel): void => {
    const tooltip = tooltips.get(panel.id);
    if (tooltip) panel.view.tab.element.title = tooltip;
    const strip = panel.view.tab.element;
    const tab = strip.matches(".dv-default-tab")
      ? strip
      : strip.querySelector(".dv-default-tab");
    if (tab && !tab.querySelector(".dock-tab-icon")) {
      const icon = document.createElement("span");
      icon.className = "dock-tab-icon";
      icon.dataset.ext = /\.([a-z0-9]+)$/i.exec(panel.id)?.[1]?.toLowerCase();
      icon.innerHTML = callbacks.icon(panel.id);
      tab.prepend(icon);
    }
    place();
  };
  api.onDidAddPanel(label);
  const note = (): void => {
    const gap = gutter();
    for (const panel of api.panels) {
      const spot = spotOf(panel, api.groups, gap);
      if (spot) live.set(panel.id, spot);
    }
  };
  api.onDidRemovePanel((panel) => {
    const spot = live.get(panel.id);
    live.delete(panel.id);
    if (spot && !quiet) remember(panel.id, spot);
    tooltips.delete(panel.id);
    recent = recent.filter((id) => id !== panel.id);
    for (const [element, id] of pending)
      if (id === panel.id) pending.delete(element);
    if (!quiet) callbacks.closed(panel.id);
  });
  // Invariant: Dragging a tab must not take focus from the panel that had
  // it (the composer keeps its caret and draft while the chat moves).
  let held: HTMLElement | null = null;
  container.addEventListener(
    "pointerdown",
    (event) => {
      const active = document.activeElement;
      held =
        (event.target as Element).closest?.(".dv-tab") &&
        active instanceof HTMLElement &&
        container.contains(active)
          ? active
          : null;
    },
    true,
  );
  const refocus = (): void => {
    const element = held;
    held = null;
    const active = document.activeElement;
    if (element?.isConnected && (!active || active === document.body))
      element.focus({ preventScroll: true });
  };
  api.onDidMovePanel(refocus);
  container.addEventListener("dragend", refocus);
  container.addEventListener(
    "focusin",
    (event) => {
      const target = event.target as Element | null;
      const group = api.groups.find((item) => item.element.contains(target));
      if (group && !group.isActive) group.activePanel?.api.setActive();
    },
    true,
  );
  container.addEventListener(
    "mousedown",
    (event) => {
      if (event.button === 1 && (event.target as Element).closest?.(".dv-tab"))
        event.preventDefault();
    },
    true,
  );
  container.addEventListener("auxclick", (event) => {
    if (event.button !== 1 || event.defaultPrevented) return;
    const tab = (event.target as Element).closest?.(".dv-tab");
    if (!tab) return;
    const panel = api.panels.find(
      (item) =>
        item.view.tab.element.contains(tab) ||
        tab.contains(item.view.tab.element),
    );
    if (!panel) return;
    event.preventDefault();
    panel.api.close();
  });
  // Invariant: A drag-selection stays in the window (or the copyable path)
  // where the press began; divider highlights wait for the release. The
  // release lifts the limit, so keyboard and script selections reach every
  // window, and the finished selection keeps its ends.
  let scope: Element | null = null;
  container.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0) return;
      const next = (event.target as Element).closest?.(
        "#conv-cwd, .dv-render-overlay, .dv-content-container",
      );
      if (!next) return;
      scope?.classList.remove("dock-select-scope");
      scope = next;
      scope.classList.add("dock-select-scope");
      container.classList.add("dock-scoped");
      document.body.classList.add("pointer-held");
      const release = new AbortController();
      const end = () => {
        document.body.classList.remove("pointer-held");
        container.classList.remove("dock-scoped");
        scope?.classList.remove("dock-select-scope");
        scope = null;
        release.abort();
      };
      for (const type of ["pointerup", "pointercancel"])
        window.addEventListener(type, end, { signal: release.signal });
    },
    true,
  );
  const fit = (
    targets: [DockGroup, number][],
    axis: "width" | "height",
  ): void => {
    // Invariant: targets are card sizes; a slot also holds the gutter.
    const slot = gutter();
    for (let pass = 0; pass < 2; pass++)
      for (const [group, target] of targets)
        if (api.groups.includes(group))
          group.api.setSize({ [axis]: target + slot });
  };
  // Invariant: When a window closes, only its neighbour toward the chat (or
  // its only neighbour) takes the freed space; every other window keeps its
  // size. Sizes are recorded before any close a pointer or panes.ts starts.
  let sizes = new Map<DockGroup, DOMRect>();
  const record = (): void => {
    sizes = new Map(
      api.groups.map((group) => [group, group.element.getBoundingClientRect()]),
    );
  };
  container.addEventListener("pointerdown", record, true);
  api.onDidRemoveGroup((removed) => {
    const gone = sizes.get(removed);
    if (!gone) return;
    const chat = api.groups.find((group) =>
      group.panels.some((panel) => kept.has(panel.id)),
    );
    const neighbours = adjacent(gone, sizes, removed, gutter());
    const towardChat = chat && sizes.get(chat);
    const pick = (side: DockGroup[][]): DockGroup[] =>
      side.find((groups) => groups.length) ?? [];
    const [before, after, vertical] = neighbours;
    const chatAfter = towardChat
      ? vertical
        ? towardChat.top >= gone.bottom
        : towardChat.left >= gone.right
      : false;
    const growing = pick(chatAfter ? [after, before] : [before, after]);
    if (!growing.length) return;
    const keep = [...sizes].filter(
      ([group]) => group !== removed && api.groups.includes(group),
    );
    const axis = vertical ? "height" : "width";
    const freed = gone[axis] + gutter();
    queueMicrotask(() =>
      fit(
        keep.map(([group, rect]) => [
          group,
          rect[axis] + (growing.includes(group) ? freed : 0),
        ]),
        axis,
      ),
    );
  });
  api.onDidActivePanelChange(({ panel }) => {
    if (panel) recent = [...recent.filter((id) => id !== panel.id), panel.id];
    callbacks.changed();
  });
  api.onDidLayoutChange(() => {
    note();
    callbacks.changed();
  });
  const silently = (run: () => void): void => {
    quiet++;
    try {
      run();
    } finally {
      quiet--;
    }
  };
  return {
    show(spec, placement = {}) {
      const existing = api.getPanel(spec.id);
      if (existing) {
        if (!placement.background) existing.api.setActive();
        return;
      }
      if (spec.tooltip) tooltips.set(spec.id, spec.tooltip);
      if (spec.keep) kept.add(spec.id);
      const spot = spots.get(spec.id);
      const back = spot && api.getPanel(spot.ref);
      const beside = placement.rightOf && api.getPanel(placement.rightOf);
      const near = placement.withPanel && api.getPanel(placement.withPanel);
      const across = spot?.direction === "left" || spot?.direction === "right";
      api.addPanel({
        id: spec.id,
        component: "panel",
        title: spec.title,
        inactive: placement.background && !!(back || near || beside),
        ...(back
          ? {
              position: {
                referencePanel: back,
                ...(spot.direction === "within"
                  ? { index: spot.index }
                  : { direction: spot.direction }),
              },
              ...(spot.size
                ? across
                  ? { initialWidth: spot.size }
                  : { initialHeight: spot.size }
                : {}),
            }
          : beside
            ? { position: { referenceGroup: beside.group, direction: "right" } }
            : near
              ? { position: { referenceGroup: near.group } }
              : {}),
      });
      const added = api.getPanel(spec.id);
      if (added && !added.api.isVisible) {
        // Invariant: A tab added out of sight is marked new until it shows.
        const tab = added.view.tab.element;
        tab.classList.add("dock-new");
        const seen = added.api.onDidVisibilityChange(({ isVisible }) => {
          if (!isVisible) return;
          tab.classList.remove("dock-new");
          seen.dispose();
        });
      }
      place();
    },
    remove(id) {
      record();
      const panel = api.getPanel(id);
      if (!panel) return;
      const spot = spotOf(panel, api.groups, gutter()) ?? live.get(id);
      silently(() => api.removePanel(panel));
      if (spot) remember(id, spot);
    },
    has: (id) => !!api.getPanel(id),
    visible: (id) => {
      const panel = api.getPanel(id);
      return !!panel?.api.isVisible && panel.group.activePanel === panel;
    },
    active: () => api.activePanel?.id ?? null,
    ids: () => api.panels.map((panel) => panel.id),
    lastActive: (test) => recent.filter(test).at(-1),
    rightmost() {
      let best: { id: string; right: number; top: number } | undefined;
      for (const group of api.groups) {
        const id = group.activePanel?.id;
        if (!id) continue;
        const { right, top } = group.element.getBoundingClientRect();
        if (
          !best ||
          right > best.right + 1 ||
          (right > best.right - 1 && top < best.top)
        )
          best = { id, right, top };
      }
      return best?.id;
    },
    save: () => api.toJSON(),
    spots: () => Object.fromEntries(spots),
    restore(layout, saved = {}) {
      for (const id of kept) {
        const content = callbacks.element(id);
        if (content?.isConnected) adopt(parking, content);
      }
      pending.clear();
      silently(() => {
        api.clear();
        if (!layout) return;
        try {
          api.fromJSON(layout);
        } catch {
          api.clear();
        }
      });
      for (const panel of api.panels) label(panel);
      spots = new Map(Object.entries(saved));
      live.clear();
      note();
      place();
    },
    dispose() {
      sizer.disconnect();
      silently(() => api.dispose());
      parking.remove();
    },
  };
}
