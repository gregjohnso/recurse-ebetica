// Exercises the operator-only /api/terminal/ws WebSocket PTY route end to end.
import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { startServer } from "../../src/server";
import { Router, jsonResponse } from "../../src/web/router";
import { registerTerminalRoutes } from "../../src/web/terminal";

describe("terminal websocket route", () => {
  test("rejects unauthenticated and cross-origin upgrades, echoes PTY input, and cleans up", async () => {
    const router = new Router();
    const terminal = registerTerminalRoutes(router, {
      cwd: async () => tmpdir(),
    });
    const running = startServer({
      websocket: terminal.websocket,
      logger: { log() {} } as never,
      handler: async (ex) => {
        if (ex.request.headers.get("x-test-operator") === "1")
          ex.state.auth_method = "local";
        try {
          return await router.dispatch(ex);
        } catch (error) {
          const status = (error as { status?: number }).status ?? 500;
          return jsonResponse({ detail: String(error) }, status);
        }
      },
    });
    try {
      const base = `http://127.0.0.1:${running.port}`;
      const unauth = await fetch(`${base}/api/terminal/ws`);
      expect(unauth.status).toBe(403);

      const xorigin = await fetch(`${base}/api/terminal/ws`, {
        headers: {
          "x-test-operator": "1",
          origin: "https://evil.example",
        },
      });
      expect(xorigin.status).toBe(403);

      const wsUrl = `ws://127.0.0.1:${running.port}/api/terminal/ws`;
      const received: string[] = [];
      let sawMeta = false;
      const ws = new WebSocket(wsUrl, {
        headers: { "x-test-operator": "1" },
      } as unknown as string[]);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), 8000);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "resize", cols: 90, rows: 24 }));
          ws.send(
            JSON.stringify({
              type: "input",
              data: "echo TERMINAL_MARKER_OK\r",
            }),
          );
        });
        ws.addEventListener("message", (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.type === "meta" && msg.running) sawMeta = true;
          if (msg.type === "output") {
            received.push(msg.data);
            if (received.join("").includes("TERMINAL_MARKER_OK")) {
              clearTimeout(timer);
              resolve();
            }
          }
        });
        ws.addEventListener("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      expect(sawMeta).toBe(true);
      ws.close();
    } finally {
      await terminal.close();
      await running.close();
    }
  });

  test("isolated tmuxSocket keeps shell state alive across server restarts and leaves $TMUX unset", async () => {
    const tmuxBin = Bun.which("tmux");
    if (!tmuxBin) return;
    const sock = `recurse-test-${process.pid}-${Date.now()}`;
    const startInstance = () => {
      const router = new Router();
      const terminal = registerTerminalRoutes(router, {
        cwd: async () => tmpdir(),
        tmuxSocket: sock,
      });
      const running = startServer({
        websocket: terminal.websocket,
        logger: { log() {} } as never,
        handler: async (ex) => {
          ex.state.auth_method = "local";
          return router.dispatch(ex);
        },
      });
      return { terminal, running };
    };
    const sendAndWait = (port: number, cmd: string, marker: string) =>
      new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminal/ws`);
        const chunks: string[] = [];
        const timer = setTimeout(() => {
          ws.close();
          reject(
            new Error(
              `timeout waiting for ${marker}; got: ${chunks.join("").slice(-300)}`,
            ),
          );
        }, 10_000);
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 }));
          setTimeout(() => {
            ws.send(JSON.stringify({ type: "input", data: `${cmd}\r` }));
          }, 250);
        });
        ws.addEventListener("message", (event) => {
          const msg = JSON.parse(String(event.data));
          if (msg.type === "output") {
            chunks.push(msg.data);
            const joined = chunks.join("");
            if (joined.includes(marker)) {
              clearTimeout(timer);
              ws.close();
              resolve(joined);
            }
          }
        });
        ws.addEventListener("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

    let first: ReturnType<typeof startInstance> | null = null;
    let second: ReturnType<typeof startInstance> | null = null;
    try {
      // Boot #1: set an env var in the shell, then shut the server down.
      first = startInstance();
      await sendAndWait(
        first.running.port,
        "export RECURSE_PERSIST_OK=SURVIVED_RESTART && echo SET_DONE_1",
        "SET_DONE_1",
      );
      await first.terminal.close();
      await first.running.close();
      first = null;

      // Boot #2: fresh server instance attaches to the surviving tmux session
      // and observes the same env var + empty $TMUX (so nested tmux works).
      second = startInstance();
      const out = await sendAndWait(
        second.running.port,
        'echo "VAR=$RECURSE_PERSIST_OK INNER_TMUX=[$TMUX]"',
        "VAR=SURVIVED_RESTART INNER_TMUX=[]",
      );
      expect(out).toContain("VAR=SURVIVED_RESTART INNER_TMUX=[]");
    } finally {
      if (first) {
        await first.terminal.close();
        await first.running.close();
      }
      if (second) {
        await second.terminal.close();
        await second.running.close();
      }
      await Bun.spawn([tmuxBin, "-L", sock, "kill-server"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      }).exited.catch(() => {});
    }
  });
});
