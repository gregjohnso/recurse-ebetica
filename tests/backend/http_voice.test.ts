import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../src/server";
import { Router, jsonResponse } from "../../src/web/router";
import {
  registerVoiceRoutes,
  type VoiceMessageSnippet,
} from "../../src/web/voice";

function makeRouter(hasKey = true) {
  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => (hasKey ? "test-key" : null),
    listAgents: () => [],
    getAgent: async () => null,
    recentMessages: async () => [],
    deliver: async () => null,
  });
  return { router, voice };
}

function exchange(
  path: string,
  opts: {
    operator?: boolean;
    agentMarker?: boolean;
    origin?: string;
    host?: string;
    upgrade?: boolean;
  } = {},
) {
  const headers = new Headers();
  if (opts.host) headers.set("host", opts.host);
  if (opts.origin) headers.set("origin", opts.origin);
  if (opts.agentMarker) headers.set("x-recurse-agent", "1");
  const request = new Request(
    `http://${opts.host ?? "127.0.0.1:8787"}${path}`,
    {
      method: "GET",
      headers,
    },
  );
  const url = new URL(request.url);
  return {
    request,
    url,
    path: url.pathname,
    client: "127.0.0.1",
    tailscaleSocket: false,
    scheme: "http",
    route: null,
    params: {},
    query: Object.fromEntries(url.searchParams.entries()),
    state: {
      auth_method: opts.operator === false ? "service" : "local",
      ...(opts.agentMarker ? { agent_marked: true } : {}),
    },
    upgrade: opts.upgrade ? () => true : undefined,
  };
}

test("voice status requires operator auth and reports availability without exposing key", async () => {
  const { router } = makeRouter(true);
  const okRes = await (
    router as unknown as {
      dispatch(ex: unknown): Promise<Response>;
    }
  ).dispatch(exchange("/api/voice/status", { operator: true }));
  expect(okRes.status).toBe(200);
  const body = (await okRes.json()) as Record<string, unknown>;
  expect(body.available).toBe(true);
  expect(body.model).toBe("gemini-4-live");
  expect(Array.isArray(body.voices)).toBe(true);
  expect(JSON.stringify(body)).not.toContain("test-key");

  await expect(
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(exchange("/api/voice/status", { operator: false })),
  ).rejects.toThrow("operator authentication required");

  await expect(
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(
      exchange("/api/voice/status", { operator: true, agentMarker: true }),
    ),
  ).rejects.toThrow("operator authentication required");
});

test("voice websocket enforces operator auth and same-origin and preserves cid", async () => {
  const { router } = makeRouter(true);
  const dispatch = (ex: unknown) =>
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(ex);

  await expect(
    dispatch(
      exchange("/api/voice/ws", {
        operator: true,
        host: "127.0.0.1:8787",
        origin: "https://evil.example",
        upgrade: true,
      }),
    ),
  ).rejects.toThrow("cross-origin WebSocket rejected");

  let upgradedData: unknown = null;
  const ex = exchange("/api/voice/ws?cid=abc123&voice=Puck", {
    operator: true,
    host: "127.0.0.1:8787",
    origin: "http://127.0.0.1:8787",
    upgrade: true,
  });
  ex.upgrade = (data: unknown) => {
    upgradedData = data;
    return true;
  };
  const upgraded = await dispatch(ex);
  expect(upgraded.status).toBe(101);
  expect(upgradedData).toEqual({ kind: "voice", cid: "abc123", voice: "Puck" });

  let fallbackData: unknown = null;
  const exBad = exchange("/api/voice/ws?cid=abc123&voice=NotAVoice", {
    operator: true,
    host: "127.0.0.1:8787",
    origin: "http://127.0.0.1:8787",
    upgrade: true,
  });
  exBad.upgrade = (data: unknown) => {
    fallbackData = data;
    return true;
  };
  await dispatch(exBad);
  expect(fallbackData).toEqual({
    kind: "voice",
    cid: "abc123",
    voice: "Aoede",
  });
});

test("simulated multi-turn voice conversation gates unprompted speech, deduplicates sends, speaks only agent replies, and stays alive across turns", async () => {
  // 1. Mock upstream Gemini Live server over real WebSocket.
  const upstreamReceived: Array<Record<string, unknown>> = [];
  let audioTurn = 0;
  let audioChunksInTurn = 0;
  const mockUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        upstreamReceived.push(msg);
        if (msg.clientContent) {
          // Real Gemini 4 Live fails if clientContent is mixed into a live audio stream.
          ws.close(1007, "clientContent not allowed during realtimeInput");
          return;
        }
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
          return;
        }
        const rt = msg.realtimeInput as
          | { audio?: { data: string }; text?: string }
          | undefined;
        if (rt?.audio) {
          audioChunksInTurn++;
          if (audioChunksInTurn === 1) {
            audioTurn++;
            const spoken = audioTurn === 1 ? "check the tests" : "ship it now";
            // Stream user speech transcription, plus an unprompted chatbot reply that MUST be muted!
            ws.send(
              JSON.stringify({
                serverContent: { inputTranscription: { text: spoken } },
              }),
            );
            ws.send(
              JSON.stringify({
                serverContent: {
                  outputTranscription: { text: "UNPROMPTED CHATBOT LEAK" },
                  modelTurn: {
                    parts: [
                      {
                        inlineData: {
                          mimeType: "audio/pcm;rate=24000",
                          data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                        },
                      },
                    ],
                  },
                  turnComplete: true,
                },
              }),
            );
          }
          return;
        }
        if (rt?.text && rt.text.startsWith("[SPEAK]")) {
          const replyText = rt.text.replace(/^\[SPEAK\]\s*/, "");
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: replyText },
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: Buffer.from([9, 8, 7, 6, 5, 4]).toString(
                          "base64",
                        ),
                      },
                    },
                  ],
                },
                turnComplete: true,
              },
            }),
          );
          audioChunksInTurn = 0;
        }
      },
    },
  });

  // 2. Fake Recurse conversation state driven by delivered operator messages.
  const delivered: string[] = [];
  const messages: VoiceMessageSnippet[] = [];
  const loggedEvents: Array<{
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const logDir = await mkdtemp(join(tmpdir(), "recurse-voice-log-"));
  const logFile = join(logDir, "logs", "voice.jsonl");
  let status = "idle";
  let repliedAt: number | null = 1000;

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 40,
    transcriptFlushMs: 50,
    log: (event, fields) => loggedEvents.push({ event, fields }),
    logFile,
    listAgents: () => [
      {
        id: "agent-1",
        title: "recurse",
        status,
        queued: 0,
        replied_at: repliedAt,
        cwd: "/tmp",
      },
    ],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status,
      queued: 0,
      replied_at: repliedAt,
      cwd: "/tmp",
    }),
    recentMessages: async () => [...messages],
    deliver: async (_cid, content) => {
      delivered.push(content);
      status = "running";
      // Simulate the coding agent thinking and replying 80ms later.
      setTimeout(() => {
        messages.push({
          role: "assistant",
          text:
            delivered.length === 1
              ? "All tests are green."
              : "Pushed to main and deployed.",
        });
        repliedAt = Date.now() / 1000;
        status = "idle";
      }, 80);
      return `msg-${delivered.length}`;
    },
  });

  const srv = startServer({
    websocket: voice.websocket,
    logger: { log() {} } as never,
    handler: async (ex) => {
      ex.state.auth_method = "local";
      try {
        return await router.dispatch(ex);
      } catch (e: unknown) {
        return jsonResponse(
          { detail: String(e) },
          (e as { status?: number })?.status ?? 500,
        );
      }
    },
  });

  try {
    const received: Array<Record<string, unknown>> = [];
    let closedEarly = false;
    const ws = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1`,
    );

    const waitFor = (pred: () => boolean, timeoutMs = 3000): Promise<void> =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (pred()) return resolve();
          if (Date.now() - start > timeoutMs)
            return reject(
              new Error(`Timed out; events=${JSON.stringify(received)}`),
            );
          setTimeout(check, 20);
        };
        check();
      });

    ws.onmessage = (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    ws.onclose = () => {
      if (received.filter((m) => m.type === "turnComplete").length < 2)
        closedEarly = true;
    };

    // Wait for setupComplete -> ready
    await waitFor(() =>
      received.some((m) => m.type === "state" && m.state === "ready"),
    );

    // Turn 1: stream PCM audio -> agent replies -> spoken back!
    ws.send(new Int16Array([100, 200, 300, 400]).buffer);
    await waitFor(
      () => received.filter((m) => m.type === "turnComplete").length >= 1,
    );

    // Session MUST still be open after Turn 1 completes!
    expect(closedEarly).toBe(false);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(delivered).toEqual(["[voice] check the tests"]);

    // Turn 2 over the SAME live socket!
    ws.send(new Int16Array([500, 600, 700, 800]).buffer);
    await waitFor(
      () => received.filter((m) => m.type === "turnComplete").length >= 2,
    );

    expect(closedEarly).toBe(false);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(delivered).toEqual([
      "[voice] check the tests",
      "[voice] ship it now",
    ]);

    // Verify ZERO unprompted chatbot text/audio leaked!
    const assistantTranscripts = received
      .filter((m) => m.type === "transcript" && m.role === "assistant")
      .map((m) => String(m.text));
    expect(assistantTranscripts).toEqual([
      "All tests are green.",
      "Pushed to main and deployed.",
    ]);
    expect(received.filter((m) => m.type === "audio").length).toBe(2);
    // Verify we NEVER sent clientContent to upstream and requested strictly verbatim [SPEAK] readback.
    expect(upstreamReceived.some((m) => "clientContent" in m)).toBe(false);
    const setupMsg = upstreamReceived.find((m) => "setup" in m)?.setup as
      | { systemInstruction?: { parts?: Array<{ text?: string }> } }
      | undefined;
    expect(setupMsg?.systemInstruction?.parts?.[0]?.text ?? "").toContain(
      "STRICTLY VERBATIM",
    );

    ws.close(1000, "test complete");
    await waitFor(() =>
      loggedEvents.some((e) => e.event === "voice_client_close"),
    );

    // Verify structured events logged to callback and voice.jsonl without secrets or raw audio.
    const names = loggedEvents.map((e) => e.event);
    expect(names).toContain("voice_open");
    expect(names).toContain("voice_ready");
    expect(names).toContain("voice_sent");
    expect(names).toContain("voice_speak");
    expect(names).toContain("voice_client_close");
    await new Promise((r) => setTimeout(r, 80));
    const jsonl = await readFile(logFile, "utf8");
    const parsed = jsonl
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(parsed.map((r) => r.event)).toEqual(names);
    expect(jsonl).not.toContain("test-gemini-key");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
    await rm(logDir, { recursive: true, force: true });
  }
});

test("stray inputTranscription during pending [SPEAK] reply does not mute spoken output", async () => {
  const mockUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
          return;
        }
        const rt = msg.realtimeInput as { text?: string } | undefined;
        if (rt?.text && rt.text.startsWith("[SPEAK]")) {
          const replyText = rt.text.replace(/^\[SPEAK\]\s*/, "");
          // Simulate stray background inputTranscription arriving BEFORE audio starts.
          ws.send(
            JSON.stringify({
              serverContent: { inputTranscription: { text: "uh" } },
            }),
          );
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: replyText },
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                      },
                    },
                  ],
                },
                turnComplete: true,
              },
            }),
          );
        }
      },
    },
  });

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 40,
    transcriptFlushMs: 50,
    listAgents: () => [],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status: "idle",
      queued: 0,
      replied_at: 1000,
      cwd: "/tmp",
    }),
    recentMessages: async () => [],
    deliver: async () => "msg-1",
  });

  const srv = startServer({
    websocket: voice.websocket,
    logger: { log() {} } as never,
    handler: async (ex) => {
      ex.state.auth_method = "local";
      try {
        return await router.dispatch(ex);
      } catch (e: unknown) {
        return jsonResponse(
          { detail: String(e) },
          (e as { status?: number })?.status ?? 500,
        );
      }
    },
  });

  try {
    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1`,
    );
    ws.onmessage = (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    const waitFor = (pred: () => boolean, timeoutMs = 2000): Promise<void> =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (pred()) return resolve();
          if (Date.now() - start > timeoutMs)
            return reject(
              new Error(`Timed out; events=${JSON.stringify(received)}`),
            );
          setTimeout(check, 20);
        };
        check();
      });

    await waitFor(() =>
      received.some((m) => m.type === "state" && m.state === "ready"),
    );

    ws.send(
      JSON.stringify({ type: "speak", text: "Reply still plays aloud." }),
    );
    await waitFor(() => received.some((m) => m.type === "turnComplete"));

    expect(
      received
        .filter((m) => m.type === "transcript" && m.role === "assistant")
        .map((m) => m.text),
    ).toEqual(["Reply still plays aloud."]);
    expect(received.filter((m) => m.type === "audio").length).toBe(1);

    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("flushing a real operator utterance mutes pending speakingAllowed and running agents emit working without canned spoken progress", async () => {
  const upstreamReceived: Array<Record<string, unknown>> = [];
  let upstreamSocket: { send(data: string): void } | null = null;
  const mockUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (server.upgrade(req)) return;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      open(ws) {
        upstreamSocket = ws;
      },
      message(ws, raw) {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        upstreamReceived.push(msg);
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      },
    },
  });

  const delivered: string[] = [];
  const loggedEvents: Array<{
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  let status = "idle";

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 30,
    transcriptFlushMs: 40,
    log: (event, fields) => loggedEvents.push({ event, fields }),
    listAgents: () => [],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status,
      queued: 0,
      replied_at: 1000,
      cwd: "/tmp",
      activity: status === "running" ? "working through tools" : null,
    }),
    recentMessages: async () => [],
    deliver: async (_cid, content) => {
      delivered.push(content);
      status = "running";
      return "msg-1";
    },
  });

  const srv = startServer({
    websocket: voice.websocket,
    logger: { log() {} } as never,
    handler: async (ex) => {
      ex.state.auth_method = "local";
      try {
        return await router.dispatch(ex);
      } catch (e: unknown) {
        return jsonResponse(
          { detail: String(e) },
          (e as { status?: number })?.status ?? 500,
        );
      }
    },
  });

  try {
    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1`,
    );
    ws.onmessage = (ev) => {
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    };
    const waitFor = (pred: () => boolean, timeoutMs = 2000): Promise<void> =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (pred()) return resolve();
          if (Date.now() - start > timeoutMs)
            return reject(
              new Error(`Timed out; events=${JSON.stringify(received)}`),
            );
          setTimeout(check, 20);
        };
        check();
      });

    await waitFor(() =>
      received.some((m) => m.type === "state" && m.state === "ready"),
    );

    // Put the session into speakingAllowed = true without completing that turn yet.
    ws.send(JSON.stringify({ type: "speak", text: "Previous reply pending." }));
    await waitFor(() =>
      upstreamReceived.some(
        (m) =>
          typeof (m.realtimeInput as { text?: string } | undefined)?.text ===
          "string",
      ),
    );

    // Operator speaks a real utterance; flushUserTranscript delivers it and must clear speakingAllowed.
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "run the build now" },
        },
      }),
    );
    await waitFor(() => received.some((m) => m.type === "sent"));
    expect(delivered).toEqual(["[voice] run the build now"]);

    // Gemini's own reaction arrives right after the operator spoke; it must stay muted.
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "SURE I CAN HELP WITH THAT" },
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                },
              },
            ],
          },
          turnComplete: true,
        },
      }),
    );

    // Agent stays running and emits live working events without any spoken progress check-in.
    await waitFor(
      () => received.filter((m) => m.type === "working").length >= 2,
    );

    expect(
      received.filter((m) => m.type === "transcript" && m.role === "assistant"),
    ).toEqual([]);
    expect(received.filter((m) => m.type === "audio")).toEqual([]);
    expect(
      loggedEvents.some(
        (e) => e.event === "voice_speak" && e.fields?.kind === "progress",
      ),
    ).toBe(false);

    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});
