// Lazy-loaded xterm.js view for Recurse's single persistent Terminal pane.
// Connects to /api/terminal/ws, mirrors the active theme tokens, and auto-fits
// inside resizable dock windows.
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { ensureStylesheet } from "../util.js";

type ServerMessage =
  | { type: "output"; data: string }
  | {
      type: "meta";
      running: boolean;
      cwd: string;
      pid: number | null;
      exitCode: number | null;
    }
  | { type: "exit"; code: number };

function isLightBg(bg: string): boolean {
  const m = bg.match(/\d+/g);
  if (m && m.length >= 3) {
    const [r, g, b] = [Number(m[0]), Number(m[1]), Number(m[2])];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140;
  }
  const hex = bg.match(/^#([0-9a-f]{6})$/i)?.[1];
  if (hex) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 140;
  }
  return false;
}

function readTheme(): ITheme {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;
  const bg = token("--bg", "#14161a");
  const text = token("--text", "#e5e7eb");
  const accent = token("--accent", "#7dd3fc");
  const running = token("--running", "#34d399");
  const warn = token("--warn", "#fbbf24");
  const danger = token("--danger", "#f87171");
  const muted = token("--muted", "#9ca3af");
  const selection = token("--row-selected", "rgba(125, 211, 252, 0.25)");
  const light = isLightBg(
    getComputedStyle(document.body).backgroundColor || bg,
  );

  if (light) {
    return {
      background: bg,
      foreground: text,
      cursor: accent,
      cursorAccent: bg,
      selectionBackground: selection,
      black: "#1f2328",
      red: "#cf222e",
      green: "#1a7f37",
      yellow: "#9a6700",
      blue: "#0969da",
      magenta: "#8250df",
      cyan: "#0f766e",
      white: "#57606a",
      brightBlack: "#6e7781",
      brightRed: "#a40e26",
      brightGreen: "#116329",
      brightYellow: "#7d4e00",
      brightBlue: "#0550ae",
      brightMagenta: "#6639ba",
      brightCyan: "#115e59",
      brightWhite: "#24292f",
    };
  }

  return {
    background: bg,
    foreground: text,
    cursor: accent,
    cursorAccent: bg,
    selectionBackground: selection,
    black: "#1f2430",
    red: danger,
    green: running,
    yellow: warn,
    blue: "#60a5fa",
    magenta: "#c084fc",
    cyan: "#22d3ee",
    white: text,
    brightBlack: muted,
    brightRed: "#fca5a5",
    brightGreen: "#6ee7b7",
    brightYellow: "#fde047",
    brightBlue: "#93c5fd",
    brightMagenta: "#d8b4fe",
    brightCyan: "#67e8f9",
    brightWhite: "#f9fafb",
  };
}

const TERMINAL_FONT_FAMILY =
  'Monaco, Menlo, "JetBrains Mono", ui-monospace, monospace';

export interface TerminalController {
  mount(container: HTMLElement, cid: string): void;
  restart(cwd?: string): void;
  focus(): void;
  fit(): void;
}

let singleton: TerminalController | null = null;

function loadTerminalStyles(): Promise<void> {
  return new Promise((resolve) => {
    ensureStylesheet("terminal-pane-css", "terminal.css");
    const link = document.getElementById(
      "terminal-pane-css",
    ) as HTMLLinkElement | null;
    if (!link || link.sheet) return resolve();
    link.addEventListener("load", () => resolve(), { once: true });
    link.addEventListener("error", () => resolve(), { once: true });
  });
}

export function terminalController(
  onMeta: (meta: {
    running: boolean;
    cwd: string;
    exitCode: number | null;
  }) => void,
): TerminalController {
  if (singleton) return singleton;
  const stylesReady = loadTerminalStyles();

  const host = document.createElement("div");
  host.className = "terminal-host";
  const statusEl = document.createElement("p");
  statusEl.className = "terminal-status";
  statusEl.hidden = true;

  const term = new Terminal({
    cursorBlink: true,
    convertEol: false,
    fontFamily: TERMINAL_FONT_FAMILY,
    fontSize: 13,
    lineHeight: 1.0,
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    scrollback: 5000,
    theme: readTheme(),
  });
  const fitAddon = new FitAddon();
  term.loadAddon(fitAddon);
  term.loadAddon(
    new WebLinksAddon((_event, uri) => {
      window.open(uri, "_blank", "noopener,noreferrer");
    }),
  );
  let webglLoaded = false;
  const attachWebgl = () => {
    if (webglLoaded) return;
    try {
      const webgl = new WebglAddon(true);
      webgl.onContextLoss(() => {
        webgl.dispose();
        webglLoaded = false;
      });
      term.loadAddon(webgl);
      webglLoaded = true;
    } catch {}
  };

  let opened = false;
  let socket: WebSocket | null = null;
  let activeCid = "";
  let shellExited = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelay = 500;
  let fitFrame = 0;

  const setStatus = (text: string) => {
    statusEl.textContent = text;
    statusEl.hidden = !text;
  };

  const sendJson = (payload: Record<string, unknown>) => {
    if (socket?.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify(payload));
  };

  const syncSize = () => {
    if (!opened || !host.isConnected || !host.clientWidth || !host.clientHeight)
      return;
    try {
      fitAddon.fit();
      sendJson({ type: "resize", cols: term.cols, rows: term.rows });
    } catch {}
  };

  const scheduleFit = () => {
    if (fitFrame) return;
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      syncSize();
    });
  };

  const connect = () => {
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING)
    )
      return;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const query = activeCid ? `?cid=${encodeURIComponent(activeCid)}` : "";
    const wsUrl = `${proto}//${location.host}/api/terminal/ws${query}`;
    setStatus("Connecting to terminal…");
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (error) {
      setStatus(
        `Terminal connection blocked: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    socket = ws;

    ws.addEventListener("open", () => {
      if (socket !== ws) return;
      reconnectDelay = 500;
      setStatus("");
      term.reset();
      scheduleFit();
    });

    ws.addEventListener("message", (event) => {
      if (socket !== ws || typeof event.data !== "string") return;
      let msg: ServerMessage;
      try {
        msg = JSON.parse(event.data) as ServerMessage;
      } catch {
        return;
      }
      if (msg.type === "output") {
        term.write(msg.data);
      } else if (msg.type === "meta") {
        shellExited = !msg.running && msg.exitCode !== null;
        onMeta({
          running: msg.running,
          cwd: msg.cwd,
          exitCode: msg.exitCode,
        });
        if (shellExited)
          setStatus(
            `Shell exited (code ${msg.exitCode}). Press Enter to start a new shell.`,
          );
        else setStatus("");
      } else if (msg.type === "exit") {
        shellExited = true;
        setStatus(
          `Shell exited (code ${msg.code}). Press Enter to start a new shell.`,
        );
      }
    });

    ws.addEventListener("close", () => {
      if (socket !== ws) return;
      socket = null;
      if (!host.isConnected) return;
      setStatus("Disconnected — reconnecting…");
      const delay = reconnectDelay;
      reconnectDelay = Math.min(reconnectDelay * 2, 5000);
      reconnectTimer = setTimeout(connect, delay);
    });
  };

  term.onData((data) => {
    if (shellExited) {
      if (data === "\r" || data === "\n") {
        shellExited = false;
        setStatus("");
        term.reset();
        sendJson({ type: "restart" });
        scheduleFit();
      }
      return;
    }
    sendJson({ type: "input", data });
  });
  term.onResize(({ cols, rows }) => sendJson({ type: "resize", cols, rows }));

  const resizeObserver = new ResizeObserver(scheduleFit);
  resizeObserver.observe(host);

  const syncTheme = () => {
    term.options.theme = readTheme();
    scheduleFit();
  };
  const themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [
      "data-theme",
      "data-tui",
      "data-studio",
      "style",
      "class",
    ],
  });
  const themeStyle = document.getElementById("theme");
  if (themeStyle)
    themeObserver.observe(themeStyle, {
      childList: true,
      characterData: true,
      subtree: true,
    });

  let mountedContainer: HTMLElement | null = null;
  const forwardFocus = () => {
    if (opened && host.isConnected) term.focus();
  };
  host.addEventListener("pointerdown", () => {
    requestAnimationFrame(forwardFocus);
  });

  singleton = {
    mount(container: HTMLElement, cid: string) {
      activeCid = cid;
      if (mountedContainer !== container) {
        mountedContainer?.removeEventListener("focus", forwardFocus);
        mountedContainer = container;
        container.addEventListener("focus", forwardFocus);
      }
      if (host.parentElement !== container) {
        container.replaceChildren(host, statusEl);
      }
      if (!opened) {
        opened = true;
        void stylesReady.then(() => {
          if (!host.isConnected) {
            opened = false;
            return;
          }
          term.open(host);
          attachWebgl();
          connect();
          scheduleFit();
          term.focus();
        });
        return;
      }
      connect();
      scheduleFit();
    },
    restart(cwd?: string) {
      setStatus("");
      term.reset();
      if (socket?.readyState === WebSocket.OPEN) {
        sendJson({ type: "restart", ...(cwd ? { cwd } : {}) });
        scheduleFit();
      } else {
        connect();
      }
      term.focus();
    },
    focus() {
      term.focus();
    },
    fit() {
      scheduleFit();
    },
  };
  return singleton;
}
