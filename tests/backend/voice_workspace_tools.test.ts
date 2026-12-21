// Tests read-only voice workspace tools (list_files, read_file, grep_files)
// including confinement/secret refusal, plus optional send_to_agent subscribe.
import { describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  voiceGrepFiles,
  voiceListFiles,
  voiceReadFile,
} from "../../src/web/voice/workspace_tools";
import { registerVoiceRoutes } from "../../src/web/voice";
import type {
  VoiceBackendConnection,
  VoiceBackendEvent,
  VoiceProvider,
  VoiceToolResponse,
} from "../../src/web/voice";
import { Router, jsonResponse } from "../../src/web/router";
import { startServer } from "../../src/server";

describe("voice read-only workspace tools", () => {
  test("lists, reads, and greps workspace files while refusing escapes, symlinks, binaries, and secrets", async () => {
    const base = mkdtempSync(join(tmpdir(), "voice-ws-tools-"));
    const root = join(base, "repo");
    const outside = join(base, "outside.txt");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(outside, "top secret outside\n");
    writeFileSync(
      join(root, "README.md"),
      "# Reef Dashboard\n3D WASM coral sim.\n",
    );
    writeFileSync(join(root, "src/sim.rs"), "pub fn tick_coral() {}\n");
    writeFileSync(join(root, ".env"), "OPENAI_API_KEY=sk-secret\n");
    writeFileSync(join(root, "auth.json"), '{"key":"secret"}\n');
    writeFileSync(join(root, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    symlinkSync(outside, join(root, "escape.txt"));

    try {
      const listed = await voiceListFiles(root);
      const names = listed.entries.map((e) => e.name);
      expect(names).toContain("src/");
      expect(names).toContain("README.md");
      expect(names).not.toContain(".env");
      expect(names).not.toContain("auth.json");

      const readme = await voiceReadFile(root, "README.md");
      expect(readme.content).toContain("Reef Dashboard");
      expect(readme.totalLines).toBe(3);

      const grepped = await voiceGrepFiles(root, "tick_coral");
      expect(grepped.matches.some((m) => m.includes("src/sim.rs"))).toBe(true);

      const secretGrep = await voiceGrepFiles(root, "sk-secret");
      expect(secretGrep.matches).toEqual([]);

      await expect(voiceReadFile(root, "../outside.txt")).rejects.toThrow();
      await expect(voiceReadFile(root, "escape.txt")).rejects.toThrow();
      await expect(voiceReadFile(root, ".env")).rejects.toThrow();
      await expect(voiceReadFile(root, "auth.json")).rejects.toThrow();
      await expect(voiceReadFile(root, "bin.dat")).rejects.toThrow();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("send_to_agent supports optional subscribe=true (cross-agent reply) and subscribe=false (fire-and-forget)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "voice-session-tools-"));
    writeFileSync(join(dir, "README.md"), "# Reef Sim\nRust WASM 3D tank.\n");

    let emitBackend!: (ev: VoiceBackendEvent) => void;
    const toolResponses: VoiceToolResponse[] = [];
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
    const delivered: Array<{ cid: string; content: string }> = [];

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
          sendText() {},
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
        { id: "main", title: "recurse", status: "idle", queued: 0, cwd: dir },
        {
          id: "reef",
          title: "reef tank",
          status: statusByCid.get("reef") || "idle",
          queued: 0,
          cwd: dir,
        },
      ],
      getAgent: async (cid) => ({
        id: cid,
        title: cid === "reef" ? "reef tank" : "recurse",
        status: statusByCid.get(cid) || "idle",
        queued: 0,
        cwd: dir,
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
      deliver: async (cid, content) => {
        delivered.push({ cid, content });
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
          const m = JSON.parse(String(ev.data));
          if (m.type === "state" && m.state === "ready") {
            clearTimeout(t);
            resolve();
          }
        });
      });

      // 1. Direct read_file tool call works immediately on another agent ("reef")
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_read",
            name: "read_file",
            args: { agent_id: "reef", path: "README.md" },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      const readRes = toolResponses.find((r) => r.id === "c_read");
      expect(readRes?.response.ok).toBe(true);
      expect(String(readRes?.response.content)).toContain("Rust WASM 3D tank");

      // 2. Fire-and-forget cross-agent send (subscribe: false) responds immediately and does NOT subscribe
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

      // 3. Subscribed cross-agent send (subscribe: true) defers toolResponse until reef finishes!
      statusByCid.set("reef", "running");
      emitBackend({
        type: "toolCalls",
        calls: [
          {
            id: "c_sub",
            name: "send_to_agent",
            args: {
              agent_id: "reef",
              message: "summarize features",
              subscribe: true,
            },
          },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(toolResponses.find((r) => r.id === "c_sub")).toBeUndefined();
      expect(subscribers.get("reef")?.size).toBe(1);

      // Simulate reef completing its reply and firing its view subscriber
      messagesByCid.get("reef")!.push({
        id: 11,
        role: "assistant",
        text: "Reef sim renders 3D corals and fish in WASM.",
      });
      statusByCid.set("reef", "idle");
      for (const fn of subscribers.get("reef") ?? []) fn();
      await new Promise((r) => setTimeout(r, 120));

      const subRes = toolResponses.find((r) => r.id === "c_sub");
      expect(subRes?.response.ok).toBe(true);
      expect(subRes?.response.agent_title).toBe("reef tank");
      expect(String(subRes?.response.result)).toContain(
        "3D corals and fish in WASM",
      );
      // One-shot cross-agent watch detaches cleanly after delivering
      expect(subscribers.get("reef")?.size ?? 0).toBe(0);

      ws.close();
    } finally {
      await voice.close();
      await running.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
