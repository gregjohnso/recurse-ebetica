// Tests read-only cross-workspace lookups, hosting-agent-only send_to_agent, and headset confirm signals.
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

describe("voice read-only cross-agent tools and hosting-agent-only send_to_agent", () => {
  test("search_agents/read_agent_reply read any workspace while send_to_agent targets only hosting agent", async () => {
    let emitBackend!: (ev: VoiceBackendEvent) => void;
    const toolResponses: VoiceToolResponse[] = [];
    const sentTexts: string[] = [];
    const delivered: Array<{ cid: string; text: string }> = [];
    let cancelled = 0;
    const clientMessages: Record<string, unknown>[] = [];
    const subscribers = new Map<string, Set<() => void>>();
    const messagesByCid = new Map<
      string,
      Array<{ id: number; role: string; text: string }>
    >([
      ["main", [{ id: 1, role: "user", text: "hi" }]],
      ["reef", [{ id: 10, role: "assistant", text: "Reef camera tuned." }]],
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
      deliver: async (cid, text) => {
        delivered.push({ cid, text });
        return "msg-1";
      },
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

      // 1. Read-only search_agents & read_agent_reply work across other workspaces
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_search",
            name: "search_agents",
            args: { query: "RNA folding" },
          },
          {
            id: "c_read",
            name: "read_agent_reply",
            args: { agent_id: "reef", limit: 2 },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      const searchRes = toolResponses.find((r) => r.id === "c_search");
      const matches = searchRes?.response.matches as
        | Array<{ id: string; title: string }>
        | undefined;
      expect(matches?.[0]).toMatchObject({
        id: "rna",
        title: "test PDF with GLM",
      });
      const readRes = toolResponses.find((r) => r.id === "c_read");
      expect(
        (readRes?.response.messages as Array<{ text: string }>)?.[0]?.text,
      ).toContain("Reef camera tuned.");

      // 2. send_to_agent ALWAYS targets only the hosting agent ("main"), even if agent_id is supplied
      statusByCid.set("main", "running");
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_send",
            name: "send_to_agent",
            args: {
              agent_id: "reef",
              message: "Check reef tank and tune lighting",
            },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(delivered).toEqual([
        {
          cid: "main",
          text: "[voice-work] Check reef tank and tune lighting",
        },
      ]);
      expect(toolResponses.find((r) => r.id === "c_send")).toBeUndefined();

      messagesByCid.get("main")!.push({
        id: 2,
        role: "assistant",
        text: "Coordinated with reef tank and updated the lighting.",
      });
      statusByCid.set("main", "idle");
      for (const fn of subscribers.get("main") ?? []) fn();
      await new Promise((r) => setTimeout(r, 120));

      const sendRes = toolResponses.find((r) => r.id === "c_send");
      expect(sendRes?.response.ok).toBe(true);
      expect(String(sendRes?.response.result)).toContain(
        "Coordinated with reef tank",
      );

      // 3. request_confirmation + headset confirm/cancel signals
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
