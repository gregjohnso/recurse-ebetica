// Desktop-only dividers persist widths; double-click restores defaults. Phone
// full-bleed overlays ignore stored widths and hide grips.
import { $ } from "./dom.js";

const SIDEBAR_KEY = "recurse.sidebarWidth";
const PANES_KEY = "recurse.panesWidth";

// Required shell regions declared in index.html.
const sidebarEl = $("#sidebar")!;
const panesEl = $("#panes")!;
const mq = matchMedia("(max-width: 700px)");
const isMobile = (): boolean => mq.matches;

function readWidth(key: string): number | null {
  const v = parseInt(localStorage.getItem(key) || "", 10);
  return Number.isFinite(v) ? v : null;
}

// Leave the chat column at least this wide when clamping either region.
const CHAT_MIN = 420;
const SIDEBAR_MIN = 220;
const SIDEBAR_COLLAPSE_THRESHOLD = 120;
const REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)");

function maxSidebar(): number {
  return Math.max(SIDEBAR_MIN, Math.min(640, innerWidth - CHAT_MIN));
}

function clampSidebar(w: number): number {
  return Math.round(Math.max(SIDEBAR_MIN, Math.min(w, maxSidebar())));
}

function snapSidebarWidth(targetPx: number, onDone: () => void): void {
  const current = sidebarEl.getBoundingClientRect().width;
  if (REDUCED_MOTION.matches || Math.abs(current - targetPx) < 2) {
    sidebarEl.style.width = targetPx + "px";
    onDone();
    return;
  }
  sidebarEl.classList.add("sidebar-snapping");
  let finished = false;
  let timer = 0;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    sidebarEl.removeEventListener("transitionend", onEnd);
    sidebarEl.classList.remove("sidebar-snapping");
    onDone();
  };
  const onEnd = (ev: TransitionEvent) => {
    if (ev.target === sidebarEl && ev.propertyName === "width") finish();
  };
  sidebarEl.addEventListener("transitionend", onEnd);
  timer = window.setTimeout(finish, 260);
  // Force style flush so the transition runs from the dragged width to targetPx.
  void sidebarEl.offsetWidth;
  sidebarEl.style.width = targetPx + "px";
}
// Clamp against the LIVE sidebar width so a wide sidebar + wide panes can never
// together squeeze the chat below CHAT_MIN.
function clampPanes(w: number): number {
  const sidebar = sidebarEl.getBoundingClientRect().width;
  return Math.round(
    Math.max(320, Math.min(w, innerWidth - sidebar - CHAT_MIN)),
  );
}

// The panes framework reads this on every layout so a dragged width survives
// the per-poll relayout and a fresh open of the panel. Null ⇒ fall back to the
// even flex split (also on mobile, where the overlay owns the width).
export function storedPanesWidth(): number | null {
  if (isMobile()) return null;
  const w = readWidth(PANES_KEY);
  return w == null ? null : clampPanes(w);
}

// ---- sidebar (left) -------------------------------------------------------
function applySidebar(): void {
  const w = readWidth(SIDEBAR_KEY);
  sidebarEl.style.width =
    w != null && !isMobile() ? clampSidebar(w) + "px" : "";
}

// ---- shared drag plumbing -------------------------------------------------
function makeGrip(kind: string, host: HTMLElement): HTMLDivElement {
  const g = document.createElement("div");
  g.className = "resize-grip " + kind;
  g.title = "Drag to resize · double-click to reset";
  host.appendChild(g);
  return g;
}

// onStart(e) returns a context object; onMove(e, ctx) computes/applies/persists
// the new width. Pointer capture keeps events flowing to the grip even when the
// cursor outruns it.
function draggable<C>(
  grip: HTMLElement,
  onStart: (e: PointerEvent) => C,
  onMove: (e: PointerEvent, ctx: C) => void,
  onEnd?: (e: PointerEvent, ctx: C) => void,
): void {
  grip.addEventListener("pointerdown", (e: PointerEvent) => {
    if (isMobile() || e.button !== 0) return;
    e.preventDefault();
    const ctx = onStart(e);
    grip.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    const move = (ev: PointerEvent) => onMove(ev, ctx);
    const up = (ev: PointerEvent) => {
      grip.releasePointerCapture(ev.pointerId);
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      document.body.classList.remove("resizing");
      onEnd?.(ev, ctx);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
}

// ---- wire up the grips ----------------------------------------------------
const sidebarGrip = makeGrip("sb", sidebarEl);
sidebarGrip.title = "Drag to resize or collapse · double-click to reset";
draggable(
  sidebarGrip,
  () => {
    sidebarEl.classList.remove("sidebar-snapping");
    sidebarEl.classList.add("sidebar-dragging");
    return {
      left: sidebarEl.getBoundingClientRect().left,
      prevStored: localStorage.getItem(SIDEBAR_KEY),
      prevInline: sidebarEl.style.width,
      raw: sidebarEl.getBoundingClientRect().width,
      moved: false,
    };
  },
  (e, ctx) => {
    ctx.moved = true;
    const raw = Math.max(0, Math.min(maxSidebar(), e.clientX - ctx.left));
    ctx.raw = raw;
    sidebarEl.classList.toggle("collapsing", raw < SIDEBAR_COLLAPSE_THRESHOLD);
    sidebarEl.style.width = Math.round(raw) + "px";
    if (raw >= SIDEBAR_MIN) {
      localStorage.setItem(SIDEBAR_KEY, String(Math.round(raw)));
    }
  },
  (_e, ctx) => {
    sidebarEl.classList.remove("sidebar-dragging", "collapsing");
    if (!ctx.moved) return;
    if (ctx.raw < SIDEBAR_COLLAPSE_THRESHOLD) {
      snapSidebarWidth(0, () => {
        sidebarEl.style.width = ctx.prevInline;
        if (ctx.prevStored === null) localStorage.removeItem(SIDEBAR_KEY);
        else localStorage.setItem(SIDEBAR_KEY, ctx.prevStored);
        window.dispatchEvent(
          new CustomEvent("recurse:sidebar-set-hidden", {
            detail: { hidden: true },
          }),
        );
      });
    } else if (ctx.raw < SIDEBAR_MIN) {
      snapSidebarWidth(SIDEBAR_MIN, () => {
        sidebarEl.style.width = SIDEBAR_MIN + "px";
        localStorage.setItem(SIDEBAR_KEY, String(SIDEBAR_MIN));
        window.dispatchEvent(new Event("resize"));
      });
    } else {
      window.dispatchEvent(new Event("resize"));
    }
  },
);
sidebarGrip.addEventListener("dblclick", () => {
  localStorage.removeItem(SIDEBAR_KEY);
  applySidebar();
});

// Left-edge drag handle shown while collapsed so the operator can drag the
// sidebar smoothly back open from the edge (or double-click it to pop open).
const sidebarOpenGrip = makeGrip("sb-open", document.body);
sidebarOpenGrip.id = "sidebar-open-grip";
sidebarOpenGrip.title = "Drag right to open agent list · double-click to open";
draggable(
  sidebarOpenGrip,
  () => {
    const prevStored = localStorage.getItem(SIDEBAR_KEY);
    const prevInline = sidebarEl.style.width;
    sidebarEl.classList.remove("sidebar-snapping", "desktop-hidden");
    sidebarEl.classList.add("sidebar-dragging", "collapsing");
    sidebarEl.style.width = "0px";
    return { prevStored, prevInline, raw: 0, moved: false };
  },
  (e, ctx) => {
    ctx.moved = true;
    const raw = Math.max(0, Math.min(maxSidebar(), e.clientX));
    ctx.raw = raw;
    sidebarEl.classList.toggle("collapsing", raw < SIDEBAR_COLLAPSE_THRESHOLD);
    sidebarEl.style.width = Math.round(raw) + "px";
  },
  (_e, ctx) => {
    sidebarEl.classList.remove("sidebar-dragging", "collapsing");
    if (!ctx.moved || ctx.raw < SIDEBAR_COLLAPSE_THRESHOLD) {
      snapSidebarWidth(0, () => {
        sidebarEl.style.width = ctx.prevInline;
        if (ctx.prevStored === null) localStorage.removeItem(SIDEBAR_KEY);
        else localStorage.setItem(SIDEBAR_KEY, ctx.prevStored);
        window.dispatchEvent(
          new CustomEvent("recurse:sidebar-set-hidden", {
            detail: { hidden: true },
          }),
        );
      });
      return;
    }
    const target = clampSidebar(ctx.raw);
    snapSidebarWidth(target, () => {
      sidebarEl.style.width = target + "px";
      localStorage.setItem(SIDEBAR_KEY, String(target));
      window.dispatchEvent(
        new CustomEvent("recurse:sidebar-set-hidden", {
          detail: { hidden: false },
        }),
      );
    });
  },
);
sidebarOpenGrip.addEventListener("dblclick", () => {
  applySidebar();
  window.dispatchEvent(
    new CustomEvent("recurse:sidebar-set-hidden", {
      detail: { hidden: false },
    }),
  );
});

const panesGrip = makeGrip("pn", panesEl);
draggable(
  panesGrip,
  () => ({ right: panesEl.getBoundingClientRect().right }),
  (e, ctx) => {
    const w = clampPanes(ctx.right - e.clientX);
    panesEl.style.flex = "none";
    panesEl.style.width = w + "px";
    localStorage.setItem(PANES_KEY, String(w));
  },
);
panesGrip.addEventListener("dblclick", () => {
  localStorage.removeItem(PANES_KEY);
  window.dispatchEvent(new Event("panes-relayout"));
});

// Opening a pane on mobile clears #panes' innerHTML (one column at a time),
// which detaches the grip. panes.js calls this from layout() so the handle is
// re-attached and survives a mobile-open → back-to-desktop round trip.
export function ensurePanesGrip(): void {
  if (!panesGrip.isConnected) panesEl.appendChild(panesGrip);
}

addEventListener("resize", applySidebar);
mq.addEventListener("change", applySidebar);
applySidebar();
