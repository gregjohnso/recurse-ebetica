// Tests the OpenAI Realtime VoiceProvider adapter against an isolated mock
// WebSocket server and through registerVoiceRoutes (no real network calls).
import { describe, expect, test } from "bun:test";
import {
  LIVE_TOOL_DECLARATIONS,
  createOpenAIRealtimeProvider,
  registerVoiceRoutes,
} from "../../src/web/voice";
import type { VoiceBackendEvent } from "../../src/web/voice";
import { Router, jsonResponse } from "../../src/web/router";
import { startServer } from "../../src/server";

describe("OpenAI Realtime voice provider", () => {
  test("handshakes session.update, streams audio/transcripts/tools, and queues response.create while busy", async () => {
    const received: Array<Record<string, unknown>> = [];
    let authHeader = "";

    const mockUpstream = Bun.serve({
      port: 0,
      fetch(req, srv) {
        authHeader = req.headers.get("authorization") || "";
        if (srv.upgrade(req)) return undefined;
        return new Response("upgrade required", { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          received.push(msg);
          if (msg.type === "session.update") {
            ws.send(
              JSON.stringify({ type: "session.updated", session: msg.session }),
            );
            return;
          }
          if (msg.type === "response.create") {
            const count = received.filter(
              (m) => m.type === "response.create",
            ).length;
            if (count === 1) {
              ws.send(
                JSON.stringify({
                  type: "response.created",
                  response: { id: "r1" },
                }),
              );
              ws.send(
                JSON.stringify({ type: "input_audio_buffer.speech_started" }),
              );
              ws.send(
                JSON.stringify({
                  type: "conversation.item.input_audio_transcription.completed",
                  transcript: "Check the tests",
                }),
              );
              ws.send(
                JSON.stringify({
                  type: "response.output_audio.delta",
                  delta: "AQID",
                }),
              );
              ws.send(
                JSON.stringify({
                  type: "response.output_audio_transcript.delta",
                  delta: "Checking now.",
                }),
              );
              ws.send(
                JSON.stringify({
                  type: "response.function_call_arguments.done",
                  call_id: "call_1",
                  name: "send_to_agent",
                  arguments: JSON.stringify({ message: "run tests" }),
                }),
              );
              // Complete r1 shortly so queued r2 triggers only AFTER r1 finishes.
              setTimeout(() => {
                ws.send(
                  JSON.stringify({
                    type: "response.done",
                    response: { id: "r1", status: "completed" },
                  }),
                );
              }, 30);
            } else if (count === 2) {
              ws.send(
                JSON.stringify({
                  type: "response.created",
                  response: { id: "r2" },
                }),
              );
              ws.send(
                JSON.stringify({
                  type: "response.output_audio_transcript.delta",
                  delta: "All tests passed.",
                }),
              );
              ws.send(
                JSON.stringify({
                  type: "response.done",
                  response: { id: "r2", status: "completed" },
                }),
              );
            }
          }
        },
      },
    });

    try {
      const provider = createOpenAIRealtimeProvider({
        apiKey: async () => "sk-test-voice-only",
        upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/realtime`,
      });
      expect(await provider.isAvailable()).toBe(true);
      expect(provider.capabilities.id).toBe("openai-realtime");
      expect(provider.capabilities.inputSampleRate).toBe(24_000);
      expect(provider.capabilities.outputSampleRate).toBe(24_000);
      expect(provider.capabilities.thinkingLevels).toEqual([]);

      const events: VoiceBackendEvent[] = [];
      let doneCount = 0;
      let resolveAll!: () => void;
      const allDone = new Promise<void>((r) => (resolveAll = r));

      const conn = await provider.connect(
        {
          voice: "marin",
          systemInstruction: "Be concise.",
          tools: LIVE_TOOL_DECLARATIONS,
        },
        (ev) => {
          events.push(ev);
          if (ev.type === "toolCalls") {
            // Send tool output while r1 is STILL active; response.create must queue until r1 finishes.
            conn.sendToolResponses([
              {
                id: "call_1",
                name: "send_to_agent",
                response: { ok: true, result: "14 pass" },
              },
            ]);
          }
          if (ev.type === "turnComplete") {
            doneCount++;
            if (doneCount === 2) resolveAll();
          }
        },
      );

      conn.sendAudio("AAAA");
      conn.sendText("Check the tests");
      await allDone;
      conn.close();

      expect(authHeader).toBe("Bearer sk-test-voice-only");
      const update = received.find((m) => m.type === "session.update") as {
        session: {
          audio: {
            output: { voice: string };
            input: { format: { rate: number } };
          };
          tools: Array<{
            name: string;
            parameters: {
              type: string;
              properties: Record<string, { type: string }>;
            };
          }>;
        };
      };
      expect(update.session.audio.output.voice).toBe("marin");
      expect(update.session.audio.input.format.rate).toBe(24_000);
      expect(update.session.tools.map((t) => t.name)).toEqual([
        "send_to_agent",
        "search_agents",
        "read_agent_reply",
        "list_agents",
        "request_confirmation",
      ]);
      expect(update.session.tools[0]?.parameters.type).toBe("object");
      expect(update.session.tools[0]?.parameters.properties.message?.type).toBe(
        "string",
      );
      expect(
        Object.keys(update.session.tools[0]?.parameters.properties ?? {}),
      ).toEqual(["message"]);
      expect(update.session.tools[1]?.parameters.properties.query?.type).toBe(
        "string",
      );
      expect(update.session.tools[2]?.parameters.properties.limit?.type).toBe(
        "integer",
      );
      expect(
        received.some(
          (m) => m.type === "input_audio_buffer.append" && m.audio === "AAAA",
        ),
      ).toBe(true);
      expect(received.filter((m) => m.type === "response.create")).toHaveLength(
        2,
      );
      expect(received.some((m) => m.type === "response.cancel")).toBe(true);
      expect(events.some((e) => e.type === "ready")).toBe(true);
      expect(events.some((e) => e.type === "interrupted")).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "audio" && e.data === "AQID" && e.sampleRate === 24_000,
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "transcript" &&
            e.role === "user" &&
            e.text === "Check the tests",
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) =>
            e.type === "transcript" &&
            e.role === "assistant" &&
            e.text === "All tests passed.",
        ),
      ).toBe(true);
      expect(
        events.some(
          (e) => e.type === "toolCalls" && e.calls[0]?.name === "send_to_agent",
        ),
      ).toBe(true);
    } finally {
      mockUpstream.stop(true);
    }
  });

  test("registerVoiceRoutes advertises OpenAI Realtime as default when first and available", async () => {
    const router = new Router();
    const voice = registerVoiceRoutes(router, {
      providers: [
        createOpenAIRealtimeProvider({
          apiKey: async () => "sk-test-voice-only",
        }),
      ],
      listAgents: () => [],
      getAgent: async () => null,
      recentMessages: async () => [],
      deliver: async () => null,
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
      const res = await fetch(
        `http://127.0.0.1:${running.port}/api/voice/status`,
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        available: boolean;
        provider: string;
        model: string;
        providers: Array<{
          id: string;
          inputSampleRate: number;
          thinkingLevels: string[];
        }>;
      };
      expect(data.available).toBe(true);
      expect(data.provider).toBe("openai-realtime");
      expect(data.model).toBe("gpt-realtime-2.1");
      expect(data.providers[0]?.inputSampleRate).toBe(24_000);
      expect(data.providers[0]?.thinkingLevels).toEqual([]);
    } finally {
      await voice.close();
      await running.close();
    }
  });
});
