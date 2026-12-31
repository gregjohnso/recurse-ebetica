// Phones show the conversation controls (safety, tokens, model) under the
// title bar instead of below the composer. Scrolling the thread down by hand
// slides them away; scrolling up brings them back.
import { $ } from "./dom.js";
import { recentProgrammaticScroll } from "./thread-scroll/index.js";

const phone = matchMedia("(max-width: 700px)");
const embedded = document.documentElement.hasAttribute("data-embed");
const controls = $("#conv-controls")!;
const home = controls.parentElement!;
const next = controls.nextElementSibling;
const scroll = $("#scroll")!;
let touched = -Infinity;
let last = 0;
let away = false;
let scrollFrame = 0;

function place(): void {
  if (phone.matches && !embedded) scroll.before(controls);
  else home.insertBefore(controls, next);
  away = false;
  controls.classList.remove("away");
}
place();
phone.addEventListener("change", place);
new ResizeObserver(() =>
  document.documentElement.style.setProperty(
    "--conv-controls-height",
    `${Math.ceil(controls.getBoundingClientRect().height)}px`,
  ),
).observe(controls);
scroll.addEventListener("touchmove", () => (touched = performance.now()), {
  passive: true,
});
scroll.addEventListener(
  "scroll",
  () => {
    if (!phone.matches || scrollFrame) return;
    scrollFrame = requestAnimationFrame(() => {
      scrollFrame = 0;
      // Spec: iOS rubber-banding scrolls past either end and springs back;
      // measuring within the real range keeps that bounce from moving them.
      const end = scroll.scrollHeight - scroll.clientHeight;
      const top = Math.min(Math.max(scroll.scrollTop, 0), end);
      if (recentProgrammaticScroll()) {
        last = top;
        return;
      }
      const delta = top - last;
      last = top;
      // Spec: Only the reader's own scrolling (and its momentum) moves them;
      // the thread following a reply does not.
      if (performance.now() - touched > 1000) return;
      if (Math.abs(delta) < 4) return;
      const nextAway = delta > 0 && top > 0;
      if (nextAway !== away) {
        away = nextAway;
        controls.classList.toggle("away", away);
      }
    });
  },
  { passive: true },
);
