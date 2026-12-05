// Settings > Tips & shortcuts: opens the Tips pane and renders the live
// keyboard shortcuts reference from keymap.ts.
import { SHORTCUT_GROUPS, formatShortcutKey } from "../keymap.js";
import { openPane } from "../panes.js";
import { chordLabel } from "../state.js";
import { settingsRow } from "./layout.js";

export function buildTipsLinkSection(
  body: HTMLElement,
  close: () => void,
): void {
  const group = document.createElement("div");
  group.className = "settings-row-group";
  group.append(
    settingsRow("Open Tips", "Browse all tips", () => {
      close();
      openPane("tips");
    }),
  );
  body.append(group);
}

export function buildShortcutsSection(body: HTMLElement): void {
  const host = document.createElement("div");
  host.className = "settings-shortcuts";
  for (const group of SHORTCUT_GROUPS) {
    const section = document.createElement("section");
    section.className = "shortcut-group";
    const title = document.createElement("div");
    title.className = "shortcut-title";
    title.textContent = group.title;
    const keys = document.createElement("div");
    keys.className = "keys";
    for (const item of group.items) {
      const row = document.createElement("span");
      row.className = "k";
      item.keys.forEach((raw, index) => {
        const key = document.createElement("kbd");
        if (item.platform) {
          const shifted = !!item.shift && index === 0;
          key.textContent = chordLabel(raw, shifted, shifted);
        } else key.textContent = formatShortcutKey(raw);
        row.appendChild(key);
      });
      row.append(document.createTextNode(item.description));
      keys.appendChild(row);
    }
    section.append(title, keys);
    host.appendChild(section);
  }
  body.append(host);
}
