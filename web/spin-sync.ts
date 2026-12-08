// Keeps working spinners and waiting pulses in phase across the sidebar,
// conversation header, and live status bar.
const SYNCED_ANIMATIONS = new Set(["state-spin", "state-pulse", "tui-braille"]);
document.addEventListener("animationstart", (event) => {
  if (!SYNCED_ANIMATIONS.has(event.animationName)) return;
  for (const animation of (event.target as Element).getAnimations())
    if (SYNCED_ANIMATIONS.has((animation as CSSAnimation).animationName))
      animation.startTime = 0;
});
