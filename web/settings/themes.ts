/** Live theme overrides shared by the version probe and Settings. */
import { apiJson } from "../api.js";
import { applyCustomThemeCss } from "./theme-css.js";

/** Version polls must not undo an unsaved local preview. */
let themePreviewActive = false;
let themeRevision = 0;
const initialCustomCss = document.getElementById("theme")?.dataset.customCss;
if (initialCustomCss) applyCustomThemeCss(initialCustomCss);

const themeColor = document.querySelector<HTMLMetaElement>(
  'meta[name="theme-color"]',
);
function syncThemeColor(): void {
  const style = getComputedStyle(document.documentElement);
  const resolvedBodyBg = document.body
    ? getComputedStyle(document.body).backgroundColor.trim()
    : "";
  const bg =
    (resolvedBodyBg &&
    resolvedBodyBg !== "transparent" &&
    resolvedBodyBg !== "rgba(0, 0, 0, 0)"
      ? resolvedBodyBg
      : "") ||
    style.getPropertyValue("--frame-bg").trim() ||
    style.getPropertyValue("--bg").trim();
  if (themeColor && bg) themeColor.content = bg;
  const sans = style.getPropertyValue("--font-sans").trim();
  document.documentElement.toggleAttribute(
    "data-tui",
    /^["']?(?:Monaco|Menlo|JetBrains Mono)["']?\b/i.test(sans),
  );
  document.documentElement.toggleAttribute(
    "data-studio",
    parseFloat(style.getPropertyValue("--content-inset")) > 0,
  );
}
syncThemeColor();
window.addEventListener("load", syncThemeColor, { once: true });
matchMedia("(prefers-color-scheme: light)").addEventListener(
  "change",
  syncThemeColor,
);

export function setThemePreview(active: boolean): void {
  themeRevision++;
  themePreviewActive = active;
}

export function applyTheme(theme: {
  css: string;
  customCss?: string;
  version: string;
}): void {
  const style = document.getElementById("theme");
  if (!style) return;
  style.textContent = theme.css;
  style.dataset.version = theme.version;
  applyCustomThemeCss(theme.customCss ?? "");
  syncThemeColor();
  window.dispatchEvent(new Event("recurse:theme-changed"));
}

export async function refreshTheme(
  version?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (
    themePreviewActive ||
    !version ||
    document.getElementById("theme")?.dataset.version === version
  )
    return;
  const revision = themeRevision;
  const { response, data } = await apiJson<{
    css: string;
    customCss?: string;
    version: string;
  }>(
    "/api/settings/theme",
    { cache: "no-store", signal },
    { availability: "optional", timeoutMs: 8_000 },
  );
  if (response.ok && !themePreviewActive && revision === themeRevision)
    applyTheme(data);
}
