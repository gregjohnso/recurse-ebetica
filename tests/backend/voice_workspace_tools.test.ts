// Tests voice search_agents cross-workspace discovery and optional send_to_agent subscribe.
import { describe, expect, test } from "bun:test";
import { registerVoiceRoutes } from "../../src/web/voice";
import type {
  VoiceBackendConnection,
  VoiceBackendEvent,
  VoiceProvider,
  VoiceToolResponse,
} from "../../src/web/voice";
import { Router, jsonResponse } from "../../src/web/router";
import { startServer } from "../../src/server";

describe("voice search_agents and optional send_to_agent subscribe", () => {
  test("search_agents finds workspaces by transcript content and send_to_agent honors subscribe=true/false", async () => {
    let emitBackend!: (ev: VoiceBackendEvent) => void;
    const toolResponses: VoiceToolResponse[] = [];
    const sentTexts: string[] = [];
    let cancelled = 0;
    const clientMessages: Record<string, unknown>[] = [];
    const subscribers = new Map<string, Set<() => void>>();
    const messagesByCid = new Map<
      string,
      Array<{ id: number; role: string; text: string }>
    >([
      ["main", [{ id: 1, role: "user", text: "hi" }]],
      ["reef", [{ id: 10, role: "assistant", text: "old reef message" }]],
    ]);
    const statusByCid = new Map<string, string>([
      ["main", "idle"],
      ["reef", "idle"],
    ]);

    const fakeProvider: VoiceProvider = {
      capabilities: {
        id: "fake",
        label: "Fake",
        model: "fake-rt",
        voices: ["marin"],
        defaultVoice: "marin",
        inputSampleRate: 24_000,
        outputSampleRate: 24_000,
      },
      isAvailable: async () => true,
      async connect(_opts, onEvent): Promise<VoiceBackendConnection> {
        emitBackend = onEvent;
        setTimeout(() => onEvent({ type: "ready" }), 10);
        return {
          sendAudio() {},
          sendText(text) {
            sentTexts.push(text);
          },
          cancelResponse() {
            cancelled += 1;
          },
          sendToolResponses(res) {
            toolResponses.push(...res);
          },
          close() {},
        };
      },
    };

    const router = new Router();
    const voice = registerVoiceRoutes(router, {
      providers: [fakeProvider],
      listAgents: () => [
        { id: "main", title: "recurse", status: "idle", queued: 0, cwd: null },
        {
          id: "rna",
          title: "test PDF with GLM",
          status: "idle",
          queued: 0,
          cwd: null,
        },
        {
          id: "reef",
          title: "reef tank",
          status: statusByCid.get("reef") || "idle",
          queued: 0,
          cwd: null,
        },
      ],
      searchAgents: async (query) =>
        query.toLowerCase().includes("rna")
          ? [
              {
                id: "rna",
                title: "test PDF with GLM",
                status: "idle",
                snippet: "Strong RNA folding benchmark results with baselines.",
              },
            ]
          : [],
      getAgent: async (cid) => ({
        id: cid,
        title: cid === "reef" ? "reef tank" : "recurse",
        status: statusByCid.get(cid) || "idle",
        queued: 0,
        cwd: null,
      }),
      recentMessages: async (cid) => messagesByCid.get(cid) || [],
      liveState: async (cid) => ({ status: statusByCid.get(cid) || "idle" }),
      subscribe: (cid, fn) => {
        let set = subscribers.get(cid);
        if (!set) {
          set = new Set();
          subscribers.set(cid, set);
        }
        set.add(fn);
        return () => set!.delete(fn);
      },
      deliver: async () => "msg-1",
      statusIntervalMs: 50,
    });

    const running = startServer({
      websocket: voice.websocket,
      logger: { log() {} } as never,
      handler: async (ex) => {
        ex.state.auth_method = "local";
        try {
          return await router.dispatch(ex);
        } catch (err) {
          const status = (err as { status?: number }).status ?? 500;
          return jsonResponse({ detail: String(err) }, status);
        }
      },
    });

    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${running.port}/api/voice/ws?cid=main&provider=fake`,
      );
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("timeout")), 5000);
        ws.addEventListener("message", (ev) => {
          const m = JSON.parse(String(ev.data)) as Record<string, unknown>;
          clientMessages.push(m);
          if (m.type === "state" && m.state === "ready") {
            clearTimeout(t);
            resolve();
          }
        });
      });

      // 1. search_agents finds "test PDF with GLM" when searching for "RNA folding"
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_search",
            name: "search_agents",
            args: { query: "RNA folding" },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      const searchRes = toolResponses.find((r) => r.id === "c_search");
      expect(searchRes?.response.ok).toBe(true);
      const matches = searchRes?.response.matches as
        | Array<{ id: string; title: string }>
        | undefined;
      expect(matches?.[0]).toMatchObject({
        id: "rna",
        title: "test PDF with GLM",
      });

      // 2. Fire-and-forget cross-agent send (subscribe: false)
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_fire",
            name: "send_to_agent",
            args: {
              agent_id: "reef",
              message: "kick off build",
              subscribe: false,
            },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      const fireRes = toolResponses.find((r) => r.id === "c_fire");
      expect(fireRes?.response.ok).toBe(true);
      expect(fireRes?.response.subscribed).toBe(false);
      expect(subscribers.get("reef")?.size ?? 0).toBe(0);

      // 3. Subscribed cross-agent send (subscribe: true) defers until reply arrives
      statusByCid.set("reef", "running");
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_sub",
            name: "send_to_agent",
            args: {
              agent_id: "reef",
              message: "explain mask fix in detail",
              subscribe: true,
            },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(toolResponses.find((r) => r.id === "c_sub")).toBeUndefined();
      expect(subscribers.get("reef")?.size).toBe(1);

      messagesByCid.get("reef")!.push({
        id: 11,
        role: "assistant",
        text: "CountTokenEncoder injects the learned mask token and renormalizes weights.",
      });
      statusByCid.set("reef", "idle");
      for (const fn of subscribers.get("reef") ?? []) fn();
      await new Promise((r) => setTimeout(r, 120));

      const subRes = toolResponses.find((r) => r.id === "c_sub");
      expect(subRes?.response.ok).toBe(true);
      expect(subRes?.response.agent_title).toBe("reef tank");
      expect(String(subRes?.response.result)).toContain("CountTokenEncoder");
      expect(subscribers.get("reef")?.size ?? 0).toBe(0);

      // 4. request_confirmation arms client and headset signal routes confirm/cancel
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_confirm",
            name: "request_confirmation",
            args: { prompt: "Deploy changes" },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(
        clientMessages.some(
          (m) => m.type === "confirm_request" && m.prompt === "Deploy changes",
        ),
      ).toBe(true);
      const confirmRes = toolResponses.find((r) => r.id === "c_confirm");
      expect(confirmRes?.response.awaiting_headset).toBe(true);

      ws.send(JSON.stringify({ type: "signal", action: "confirm" }));
      ws.send(JSON.stringify({ type: "signal", action: "cancel" }));
      await new Promise((r) => setTimeout(r, 80));
      expect(
        sentTexts.some(
          (t) => t.includes("[HEADSET_SIGNAL]") && t.includes("confirmed"),
        ),
      ).toBe(true);
      expect(
        sentTexts.some(
          (t) => t.includes("[HEADSET_SIGNAL]") && t.includes("cancelled"),
        ),
      ).toBe(true);
      expect(cancelled).toBeGreaterThanOrEqual(1);

      ws.close();
    } finally {
      await voice.close();
      await running.close();
    }
  });
});
