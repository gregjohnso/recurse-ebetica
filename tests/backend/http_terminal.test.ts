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
});
