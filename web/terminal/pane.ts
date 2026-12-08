// Single persistent operator Terminal pane in the desktop right rail.
// Lazy-loads xterm.js on first open so initial boot stays light.
import { registerPane } from "../panes.js";
import { TERMINAL_ICON } from "../icons.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import type { TerminalController } from "./view.js";

let viewModule: Promise<typeof import("./view.js")> | null = null;
let controller: TerminalController | null = null;
let currentBody: HTMLElement | null = null;

registerPane({
  id: "terminal",
  title: "Terminal",
  icon: TERMINAL_ICON,
  available: (ctx) => !parseConversationId(ctx.agentId).label,
  render(el, ctx) {
    currentBody = el;
    if (controller) {
      controller.mount(el, ctx.agentId);
      return;
    }
    el.innerHTML = '<p class="terminal-status">Loading terminal…</p>';
    viewModule ??= import("./view.js");
    void viewModule
      .then((mod) => {
        controller = mod.terminalController(() => {});
        if (currentBody === el && el.isConnected) {
          controller.mount(el, ctx.agentId);
          controller.focus();
        }
      })
      .catch((error) => {
        viewModule = null;
        if (currentBody === el && el.isConnected) {
          el.textContent = `Could not load terminal: ${
            error instanceof Error ? error.message : String(error)
          }`;
        }
      });
  },
  leave() {
    // Keep the persistent terminal session alive across pane/agent switches.
  },
});
