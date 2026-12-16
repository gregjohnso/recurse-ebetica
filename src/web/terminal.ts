// Operator-only interactive PTY over WebSocket for the single Terminal pane.
// One persistent login shell survives tab switches and reloads with bounded
// scrollback replay; shutdown terminates the subprocess cleanly.
import { statSync } from "node:fs";
import { homedir } from "node:os";
import type { ServerWebSocket } from "bun";
import { agentMarked, isOperator } from "./request_auth";
import { HttpError, type Router } from "./router";

const SCROLLBACK_LIMIT_BYTES = 128 * 1024;
const TMUX_SESSION = "main";
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

export interface TerminalSocketData {
  readonly kind: "terminal";
  readonly initialCwd: string;
}

interface TerminalRoutesDeps {
  cwd(cid: string): Promise<string | null>;
  signal?: AbortSignal;
  /**
   * Optional isolated tmux socket name (e.g. `"recurse-web"`). When set and
   * `tmux` is available, backs the terminal with a transparent, status-less,
   * prefix-less tmux session so the shell survives Recurse server restarts
   * without conflicting with the operator's own tmux sessions.
   */
  tmuxSocket?: string | null;
}

type ClientMessage =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "restart"; cwd?: string };

const clamp = (value: unknown, min: number, max: number, fallback: number) => {
  const n = typeof value === "number" ? Math.trunc(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
};

function existingDir(candidate: string | null | undefined): string {
  if (candidate) {
    try {
      if (statSync(candidate).isDirectory()) return candidate;
    } catch {}
  }
  return homedir();
}

function sameOriginAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host") ||
    new URL(request.url).host;
  const hostName = host
    .replace(/^\[([^\]]+)\](?::\d+)?$/, "$1")
    .replace(/:\d+$/, "");
  return (
    parsed.host.toLowerCase() === host.toLowerCase() ||
    parsed.hostname.toLowerCase() === hostName.toLowerCase()
  );
}

export function registerTerminalRoutes(
  router: Router,
  deps: TerminalRoutesDeps,
): {
  websocket: Bun.WebSocketHandler<unknown>;
  close(): Promise<void>;
} {
  const clients = new Set<ServerWebSocket<unknown>>();
  const decoder = new TextDecoder();
  const tmuxBin = deps.tmuxSocket ? Bun.which("tmux") : null;
  const tmuxSocket = tmuxBin && deps.tmuxSocket ? deps.tmuxSocket : null;
  let proc: Bun.Subprocess | null = null;
  let term: Bun.Terminal | null = null;
  let starting: Promise<void> | null = null;
  const pendingInput: string[] = [];
  let currentCwd = homedir();
  let lastCols = DEFAULT_COLS;
  let lastRows = DEFAULT_ROWS;
  let exitCode: number | null = null;
  let closed = false;

  const history: string[] = [];
  let historyBytes = 0;

  const pushHistory = (chunk: string) => {
    if (!chunk) return;
    const bytes = Buffer.byteLength(chunk, "utf8");
    history.push(chunk);
    historyBytes += bytes;
    while (historyBytes > SCROLLBACK_LIMIT_BYTES && history.length > 1) {
      const removed = history.shift()!;
      historyBytes -= Buffer.byteLength(removed, "utf8");
    }
  };

  const broadcast = (payload: Record<string, unknown>) => {
    const encoded = JSON.stringify(payload);
    for (const ws of clients) {
      try {
        ws.send(encoded);
      } catch {
        clients.delete(ws);
      }
    }
  };

  const metaPayload = () => ({
    type: "meta",
    running: proc !== null && exitCode === null,
    cwd: currentCwd,
    pid: proc?.pid ?? null,
    exitCode,
  });

  const stopProc = () => {
    const activeProc = proc;
    const activeTerm = term;
    proc = null;
    term = null;
    if (activeProc) {
      try {
        activeProc.kill("SIGTERM");
      } catch {}
    }
    if (activeTerm) {
      try {
        activeTerm.close();
      } catch {}
    }
  };

  const runTmux = async (
    args: string[],
    env: Record<string, string>,
  ): Promise<number> => {
    if (!tmuxBin || !tmuxSocket) return 1;
    const child = Bun.spawn([tmuxBin, "-L", tmuxSocket, ...args], {
      cwd: currentCwd,
      env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    return child.exited.catch(() => 1);
  };

  const buildShellEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    delete env.TMUX;
    delete env.TMUX_PANE;
    env.TERM = "xterm-256color";
    env.COLORTERM = "truecolor";
    env.CLICOLOR = "1";
    return env;
  };

  const startProc = async (cwd: string, fresh = false): Promise<void> => {
    if (closed) return;
    stopProc();
    history.length = 0;
    historyBytes = 0;
    currentCwd = existingDir(cwd);
    exitCode = null;
    const shell = process.env.SHELL || "/bin/bash";
    const env = buildShellEnv();

    let cmd: string[] = [shell, "-l"];
    if (tmuxBin && tmuxSocket) {
      if (fresh) {
        await runTmux(["kill-session", "-t", TMUX_SESSION], env);
      }
      if (closed) return;
      const hasSession =
        (await runTmux(["has-session", "-t", TMUX_SESSION], env)) === 0;
      if (closed) return;
      if (!hasSession) {
        const created =
          (await runTmux(
            [
              "-f",
              "/dev/null",
              "new-session",
              "-d",
              "-s",
              TMUX_SESSION,
              "-x",
              String(lastCols),
              "-y",
              String(lastRows),
              "-c",
              currentCwd,
              "--",
              "env",
              "-u",
              "TMUX",
              "-u",
              "TMUX_PANE",
              shell,
              "-l",
              ";",
              "set-option",
              "-g",
              "status",
              "off",
              ";",
              "set-option",
              "-g",
              "prefix",
              "None",
              ";",
              "set-option",
              "-g",
              "prefix2",
              "None",
              ";",
              "set-option",
              "-g",
              "mouse",
              "off",
              ";",
              "set-option",
              "-g",
              "history-limit",
              "50000",
              ";",
              "set-option",
              "-g",
              "default-terminal",
              "xterm-256color",
              ";",
              "set-option",
              "-ga",
              "terminal-overrides",
              ",xterm-256color:Tc",
            ],
            env,
          )) === 0;
        if (closed) return;
        if (created) {
          cmd = [
            tmuxBin,
            "-L",
            tmuxSocket,
            "attach-session",
            "-d",
            "-t",
            TMUX_SESSION,
          ];
        }
      } else {
        cmd = [
          tmuxBin,
          "-L",
          tmuxSocket,
          "attach-session",
          "-d",
          "-t",
          TMUX_SESSION,
        ];
      }
    }

    if (closed) return;
    const spawned = Bun.spawn(cmd, {
      cwd: currentCwd,
      env,
      terminal: {
        cols: lastCols,
        rows: lastRows,
        data(_terminal, data) {
          const text = decoder.decode(data, { stream: true });
          if (!text) return;
          pushHistory(text);
          broadcast({ type: "output", data: text });
        },
      },
    });
    proc = spawned;
    term = spawned.terminal ?? null;
    if (term && pendingInput.length) {
      for (const chunk of pendingInput.splice(0)) {
        try {
          term.write(chunk);
        } catch {}
      }
    }
    broadcast(metaPayload());
    void spawned.exited.then((code) => {
      if (proc !== spawned) return;
      proc = null;
      term = null;
      exitCode = code;
      broadcast({ type: "exit", code });
      broadcast(metaPayload());
    });
  };

  const ensureRunning = (cwd: string): Promise<void> => {
    if (proc) return Promise.resolve();
    if (!starting) {
      starting = startProc(cwd, false).finally(() => {
        starting = null;
      });
    }
    return starting;
  };

  router.get("/api/terminal/ws", async (ex) => {
    if (!isOperator(ex) || agentMarked(ex))
      throw new HttpError(403, "operator authentication required");
    if (!sameOriginAllowed(ex.request))
      throw new HttpError(403, "cross-origin WebSocket rejected");
    if (!ex.upgrade) throw new HttpError(426, "WebSocket upgrade unavailable");
    const cid = typeof ex.query.cid === "string" ? ex.query.cid : "";
    const resolvedCwd = cid ? await deps.cwd(cid).catch(() => null) : null;
    const data: TerminalSocketData = {
      kind: "terminal",
      initialCwd: existingDir(resolvedCwd),
    };
    if (!ex.upgrade(data))
      throw new HttpError(426, "WebSocket upgrade required");
    return new Response(null, { status: 101 });
  });

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const ws of clients) {
      try {
        ws.close(1001, "Server shutting down");
      } catch {}
    }
    clients.clear();
    stopProc();
  };

  deps.signal?.addEventListener("abort", () => void close(), { once: true });

  const websocket: Bun.WebSocketHandler<unknown> = {
    open(ws) {
      const data = ws.data as Partial<TerminalSocketData> | undefined;
      if (data?.kind !== "terminal") {
        ws.close(1008, "Invalid socket");
        return;
      }
      clients.add(ws);
      const alreadyRunning = proc !== null;
      if (alreadyRunning) {
        try {
          ws.send(JSON.stringify(metaPayload()));
          if (history.length)
            ws.send(JSON.stringify({ type: "output", data: history.join("") }));
        } catch {
          clients.delete(ws);
        }
      } else {
        void ensureRunning(data.initialCwd || homedir()).then(() => {
          if (closed || !clients.has(ws)) return;
          try {
            ws.send(JSON.stringify(metaPayload()));
          } catch {
            clients.delete(ws);
          }
        });
      }
    },
    message(_ws, raw) {
      const text =
        typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
      let msg: ClientMessage;
      try {
        msg = JSON.parse(text) as ClientMessage;
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "input" && typeof msg.data === "string") {
        if (!term) {
          if (starting && pendingInput.length < 64) pendingInput.push(msg.data);
          return;
        }
        try {
          term.write(msg.data);
        } catch {}
      } else if (msg.type === "resize") {
        lastCols = clamp(msg.cols, MIN_COLS, MAX_COLS, lastCols);
        lastRows = clamp(msg.rows, MIN_ROWS, MAX_ROWS, lastRows);
        if (term) {
          try {
            term.resize(lastCols, lastRows);
          } catch {}
        }
      } else if (msg.type === "restart") {
        const nextCwd = typeof msg.cwd === "string" ? msg.cwd : currentCwd;
        const job = startProc(nextCwd, true).finally(() => {
          if (starting === job) starting = null;
        });
        starting = job;
      }
    },
    close(ws) {
      clients.delete(ws);
    },
  };

  return { websocket, close };
}
