// Single persistent operator Terminal pane in the desktop right rail.
// Lazy-loads xterm.js on first open so initial boot stays light.
import { html } from "lit";
import { unsafeHTML } from "lit/directives/unsafe-html.js";
import { registerPane } from "../panes.js";
import { renderPowerbarControls } from "../panes/powerbar.js";
import { REFRESH_ICON, TERMINAL_ICON } from "../icons.js";
import { parseConversationId } from "../backends/conversation-id/index.js";
import { state } from "../state.js";
import type { TerminalController } from "./view.js";

let viewModule: Promise<typeof import("./view.js")> | null = null;
let controller: TerminalController | null = null;
let currentBody: HTMLElement | null = null;
let currentMeta: { running: boolean; cwd: string; exitCode: number | null } = {
  running: false,
  cwd: "",
  exitCode: null,
};

const shortCwd = (cwd: string) =>
  cwd ? cwd.split("/").filter(Boolean).slice(-2).join("/") : "";

function paintPowerbar(body: HTMLElement): void {
  const label = shortCwd(currentMeta.cwd);
  renderPowerbarControls(
    body,
    html`<div class="terminal-head">
      <span class="terminal-title">Terminal</span>
      ${label
        ? html`<span class="terminal-cwd" title=${currentMeta.cwd}
            >${label}</span
          >`
        : ""}
      <button
        type="button"
        class="icon-btn"
        title="Restart shell in active agent folder"
        aria-label="Restart shell"
        @click=${() => {
          const node = state.nodes[state.selectedId];
          controller?.restart(node?.cwd || node?.workdir || undefined);
        }}
      >
        ${unsafeHTML(REFRESH_ICON)}
      </button>
    </div>`,
    true,
  );
}

registerPane({
  id: "terminal",
  title: "Terminal",
  icon: TERMINAL_ICON,
  available: (ctx) => !parseConversationId(ctx.agentId).label,
  render(el, ctx) {
    currentBody = el;
    paintPowerbar(el);
    if (controller) {
      controller.mount(el, ctx.agentId);
      return;
    }
    viewModule ??= import("./view.js");
    void viewModule.then((mod) => {
      controller = mod.terminalController((meta) => {
        currentMeta = meta;
        if (currentBody?.isConnected) paintPowerbar(currentBody);
      });
      if (currentBody === el && el.isConnected) {
        controller.mount(el, ctx.agentId);
        controller.focus();
      }
    });
  },
  leave() {
    // Keep the persistent terminal session alive across pane/agent switches.
  },
});
