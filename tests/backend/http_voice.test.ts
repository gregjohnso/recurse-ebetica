import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../../src/server";
import { Router, jsonResponse } from "../../src/web/router";
import {
  VOICE_WORK_PREFIX,
  buildLiveContextSwitchNote,
  buildLiveSystemInstruction,
  describeVoiceActivity,
  extractCompleteSentences,
  formatLiveContextMessages,
  isShortAgentUpdate,
  registerVoiceRoutes,
  transcriptFlushDelayMs,
  type VoiceBackendConnection,
  type VoiceConnectOptions,
  type VoiceLiveState,
  type VoiceMessageSnippet,
  type VoiceProvider,
} from "../../src/web/voice";
import {
  projectionEntries,
  rowState,
} from "../../src/agents/durable/durable_rows";
import { entryRows } from "../../src/agents/view/entry_rows";
import { stampMessage } from "../../src/agents/runtime";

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
  expect(body.thinkingLevels).toEqual(["minimal", "low", "medium", "high"]);
  expect(body.defaultThinkingLevel).toBe("low");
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
  const ex = exchange("/api/voice/ws?cid=abc123&voice=Puck&mode=live", {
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
  expect(upgradedData).toEqual({
    kind: "voice",
    cid: "abc123",
    voice: "Puck",
    mode: "live",
  });

  let fallbackData: unknown = null;
  const exBad = exchange(
    "/api/voice/ws?cid=abc123&voice=NotAVoice&mode=invalid",
    {
      operator: true,
      host: "127.0.0.1:8787",
      origin: "http://127.0.0.1:8787",
      upgrade: true,
    },
  );
  exBad.upgrade = (data: unknown) => {
    fallbackData = data;
    return true;
  };
  await dispatch(exBad);
  expect(fallbackData).toEqual({
    kind: "voice",
    cid: "abc123",
    voice: "Aoede",
    mode: "relay",
  });

  // Valid thinking level propagates; invalid thinking level is ignored (falls back to default).
  let thinkingData: unknown = null;
  const exThinking = exchange(
    "/api/voice/ws?cid=abc123&mode=live&thinking=medium",
    {
      operator: true,
      host: "127.0.0.1:8787",
      origin: "http://127.0.0.1:8787",
      upgrade: true,
    },
  );
  exThinking.upgrade = (data: unknown) => {
    thinkingData = data;
    return true;
  };
  await dispatch(exThinking);
  expect(thinkingData).toEqual({
    kind: "voice",
    cid: "abc123",
    voice: "Aoede",
    mode: "live",
    thinking: "medium",
  });

  let badThinkingData: unknown = null;
  const exBadThinking = exchange(
    "/api/voice/ws?cid=abc123&mode=live&thinking=ultra",
    {
      operator: true,
      host: "127.0.0.1:8787",
      origin: "http://127.0.0.1:8787",
      upgrade: true,
    },
  );
  exBadThinking.upgrade = (data: unknown) => {
    badThinkingData = data;
    return true;
  };
  await dispatch(exBadThinking);
  expect(badThinkingData).toEqual({
    kind: "voice",
    cid: "abc123",
    voice: "Aoede",
    mode: "live",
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

test("extractCompleteSentences and describeVoiceActivity handle streaming boundaries and tool modes", () => {
  expect(
    extractCompleteSentences("Too short. Now this completes a sentence.", 0),
  ).toEqual({
    sentences: ["Too short. Now this completes a sentence."],
    nextIndex: 41,
  });

  // Path fragment at end-of-stream waits for the extension before splitting.
  expect(extractCompleteSentences("I updated src/web/voice.", 0)).toEqual({
    sentences: [],
    nextIndex: 0,
  });
  expect(
    extractCompleteSentences(
      "I updated src/web/voice.ts and verified the build.",
      0,
    ),
  ).toEqual({
    sentences: ["I updated src/web/voice.ts and verified the build."],
    nextIndex: 50,
  });

  // Paragraph break splits once >= 20 chars.
  expect(
    extractCompleteSentences(
      "First paragraph without punctuation\n\nSecond paragraph still streaming",
      0,
    ),
  ).toEqual({
    sentences: ["First paragraph without punctuation"],
    nextIndex: 37,
  });

  // Unclosed code fence does not split prematurely.
  expect(
    extractCompleteSentences("Running snippet:\n```ts\nconsole.log('hi.');", 0),
  ).toEqual({
    sentences: [],
    nextIndex: 0,
  });

  expect(describeVoiceActivity(undefined, false)).toEqual({
    activity: "thinking",
    toolRunning: false,
  });
  expect(
    describeVoiceActivity(
      { tools: [{ name: "read", status: "running" }] },
      false,
    ),
  ).toEqual({
    activity: "reading code",
    toolRunning: true,
  });
  expect(
    describeVoiceActivity(
      { tools: [{ name: "edit", status: "running" }] },
      false,
    ),
  ).toEqual({
    activity: "editing code",
    toolRunning: true,
  });
  expect(
    describeVoiceActivity(
      { tools: [{ name: "bash", status: "running" }] },
      false,
    ),
  ).toEqual({
    activity: "running a command",
    toolRunning: true,
  });
});

test("streaming voice speaks sentences incrementally, queues behind turnComplete, flushes tail instantly on finish, and locks English setup", async () => {
  const upstreamReceived: Array<Record<string, unknown>> = [];
  const spokenPrompts: string[] = [];
  let upstreamSocket: { send(data: string): void } | null = null;
  let holdFirstTurn = true;
  let firstSpeakText = "";

  const completeUpstreamSpeak = (text: string) => {
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text },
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
  };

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
          return;
        }
        const rt = msg.realtimeInput as { text?: string } | undefined;
        if (rt?.text && rt.text.startsWith("[SPEAK]")) {
          const text = rt.text.replace(/^\[SPEAK\]\s*/, "");
          spokenPrompts.push(text);
          if (holdFirstTurn && spokenPrompts.length === 1) {
            firstSpeakText = text;
            return;
          }
          completeUpstreamSpeak(text);
        }
      },
    },
  });

  const subscribers = new Set<() => void>();
  const notifyView = () => {
    for (const fn of subscribers) fn();
  };

  const messages: VoiceMessageSnippet[] = [];
  let live: VoiceLiveState = {
    status: "idle",
    runId: null,
    liveText: "",
    generationKey: null,
    toolRunning: false,
    activity: null,
    replied_at: 1000,
  };

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    // Long idle watch interval proves instant wakeup via subscribe + fast live poll.
    watchIntervalMs: 5000,
    livePollIntervalMs: 40,
    listAgents: () => [],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status: live.status,
      queued: 0,
      replied_at: live.replied_at ?? null,
      cwd: "/tmp",
      activity: live.activity ?? null,
    }),
    liveState: async () => ({ ...live }),
    subscribe: (_cid, listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    recentMessages: async () => [...messages],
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
              new Error(
                `Timed out; spoken=${JSON.stringify(spokenPrompts)} events=${JSON.stringify(received)}`,
              ),
            );
          setTimeout(check, 15);
        };
        check();
      });

    await waitFor(() =>
      received.some((m) => m.type === "state" && m.state === "ready"),
    );

    // Verify setup locks/hints English speech recognition and synthesis.
    const setupMsg = upstreamReceived.find((m) => "setup" in m)?.setup as
      | {
          generationConfig?: { speechConfig?: { languageCode?: string } };
          inputAudioTranscription?: { languageCodes?: string[] };
          systemInstruction?: { parts?: Array<{ text?: string }> };
        }
      | undefined;
    expect(setupMsg?.generationConfig?.speechConfig?.languageCode).toBe(
      "en-US",
    );
    expect(setupMsg?.inputAudioTranscription).toEqual({});
    expect(setupMsg?.systemInstruction?.parts?.[0]?.text ?? "").toContain(
      "English",
    );

    // 1. Agent starts running a tool before text streams -> working event emitted.
    live = {
      status: "running",
      runId: "run-1",
      liveText: "",
      generationKey: null,
      toolRunning: true,
      activity: "editing code",
      replied_at: 1000,
    };
    notifyView();
    await waitFor(() =>
      received.some(
        (m) => m.type === "working" && m.activity === "editing code",
      ),
    );

    // 2. Sentence 1 arrives while running -> spoken immediately!
    const s1 = "First sentence finished streaming right away.";
    const s2 = "Second sentence arrived while speaking.";
    live = {
      status: "running",
      runId: "run-1",
      liveText: s1,
      generationKey: "run-1:1",
      toolRunning: false,
      activity: "thinking",
      replied_at: 1000,
    };
    notifyView();
    await waitFor(() => spokenPrompts.length === 1);
    expect(spokenPrompts).toEqual([s1]);

    // 3. Sentence 2 arrives BEFORE sentence 1's turnComplete -> MUST be queued, not sent yet!
    live = {
      status: "running",
      runId: "run-1",
      liveText: `${s1} ${s2}`,
      generationKey: "run-1:1",
      toolRunning: false,
      activity: "thinking",
      replied_at: 1000,
    };
    notifyView();
    await new Promise((r) => setTimeout(r, 120));
    expect(spokenPrompts).toEqual([s1]);

    // 4. Sentence 1 completes -> sentence 2 is immediately dispatched!
    holdFirstTurn = false;
    completeUpstreamSpeak(firstSpeakText);
    await waitFor(() => spokenPrompts.length === 2);
    expect(spokenPrompts).toEqual([s1, s2]);
    await waitFor(
      () => received.filter((m) => m.type === "turnComplete").length >= 2,
    );

    // 5. Turn finishes with the exact same two sentences -> ZERO duplicate speech!
    messages.push({ role: "assistant", text: `${s1} ${s2}` });
    live = {
      status: "idle",
      runId: null,
      liveText: "",
      generationKey: null,
      toolRunning: false,
      activity: null,
      replied_at: 1001,
    };
    notifyView();
    await new Promise((r) => setTimeout(r, 150));
    expect(spokenPrompts).toEqual([s1, s2]);

    // 6. Second turn with a short (<20 char) tail flushed IMMEDIATELY on turn finish via subscribe!
    const t1 = "Streaming reply starts with one full sentence.";
    const tail = "All done!";
    live = {
      status: "running",
      runId: "run-2",
      liveText: `${t1} ${tail}`,
      generationKey: "run-2:1",
      toolRunning: false,
      activity: "thinking",
      replied_at: 1001,
    };
    notifyView();
    await waitFor(() => spokenPrompts.length === 3);
    expect(spokenPrompts[2]).toBe(t1);

    const finishStarted = Date.now();
    messages.push({ role: "assistant", text: `${t1} ${tail}` });
    live = {
      status: "idle",
      runId: null,
      liveText: "",
      generationKey: null,
      toolRunning: false,
      activity: null,
      replied_at: 1002,
    };
    notifyView();
    await waitFor(() => spokenPrompts.length === 4);
    expect(Date.now() - finishStarted).toBeLessThan(600);
    expect(spokenPrompts).toEqual([s1, s2, t1, tail]);

    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("relay mode smart punctuation pause timing and live mode native speech, tool calling, and async agent updates", async () => {
  expect(transcriptFlushDelayMs("Run the tests.")).toBe(750);
  expect(transcriptFlushDelayMs("Is it green?")).toBe(750);
  expect(transcriptFlushDelayMs("Ship it!")).toBe(750);
  expect(transcriptFlushDelayMs("Can you check the voice bar and")).toBe(1800);
  expect(transcriptFlushDelayMs("Mid clause", 45)).toBe(45);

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
        if (msg.clientContent) {
          ws.close(1007, "clientContent forbidden");
          return;
        }
        if (msg.setup) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
      },
    },
  });

  const subscribers = new Set<() => void>();
  const notifyView = () => {
    for (const fn of subscribers) fn();
  };
  const delivered: Array<{ cid: string; content: string }> = [];
  const messages: VoiceMessageSnippet[] = [
    { role: "assistant", text: "Previous context: tests passed on main." },
  ];
  let live: VoiceLiveState = {
    status: "idle",
    runId: null,
    liveText: "",
    generationKey: null,
    toolRunning: false,
    activity: null,
    replied_at: 1000,
  };

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 5000,
    livePollIntervalMs: 40,
    listAgents: () => [
      {
        id: "agent-1",
        title: "recurse",
        status: live.status,
        queued: 0,
        replied_at: live.replied_at ?? null,
        cwd: "/tmp",
      },
    ],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status: live.status,
      queued: 0,
      replied_at: live.replied_at ?? null,
      cwd: "/tmp",
      activity: live.activity ?? null,
    }),
    liveState: async () => ({ ...live }),
    subscribe: (_cid, listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    recentMessages: async () => [...messages],
    deliver: async (cid, content) => {
      delivered.push({ cid, content });
      live = {
        status: "running",
        runId: "run-live-1",
        liveText: "",
        generationKey: null,
        toolRunning: true,
        activity: "running a command",
        replied_at: 1000,
      };
      notifyView();
      return "msg-live-1";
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
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&mode=live`,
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
              new Error(
                `Timed out; upstream=${JSON.stringify(upstreamReceived)} events=${JSON.stringify(received)}`,
              ),
            );
          setTimeout(check, 15);
        };
        check();
      });

    await waitFor(() =>
      received.some(
        (m) => m.type === "state" && m.state === "ready" && m.mode === "live",
      ),
    );

    // Verify setup includes function tools and recent context seed.
    const setupMsg = upstreamReceived.find((m) => "setup" in m)?.setup as
      | {
          tools?: Array<{ functionDeclarations?: Array<{ name?: string }> }>;
          systemInstruction?: { parts?: Array<{ text?: string }> };
        }
      | undefined;
    const toolNames = (setupMsg?.tools?.[0]?.functionDeclarations ?? []).map(
      (d) => d.name,
    );
    expect(toolNames).toEqual([
      "send_to_agent",
      "read_agent_reply",
      "list_agents",
    ]);
    expect(setupMsg?.systemInstruction?.parts?.[0]?.text ?? "").toContain(
      "Previous context: tests passed on main.",
    );

    // 1. Native speech-to-speech plays immediately in live mode without [SPEAK] gating,
    // and inputTranscription is NOT auto-delivered to the agent.
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "Hey, what are we working on?" },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "Tests passed on main." },
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: "audio/pcm;rate=24000",
                  data: Buffer.from([5, 6, 7, 8]).toString("base64"),
                },
              },
            ],
          },
          turnComplete: true,
        },
      }),
    );
    await waitFor(() => received.some((m) => m.type === "turnComplete"));
    expect(delivered).toEqual([]);
    expect(received.filter((m) => m.type === "audio").length).toBe(1);
    expect(
      received
        .filter((m) => m.type === "transcript" && m.role === "assistant")
        .map((m) => m.text),
    ).toEqual(["Tests passed on main."]);

    // 2. Gemini Live invokes list_agents, read_agent_reply, and send_to_agent.
    upstreamSocket!.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            { id: "c1", name: "list_agents", args: {} },
            { id: "c2", name: "read_agent_reply", args: { limit: 2 } },
            {
              id: "c3",
              name: "send_to_agent",
              args: { message: "Run the full lint check" },
            },
          ],
        },
      }),
    );
    await waitFor(() => upstreamReceived.some((m) => "toolResponse" in m));
    expect(delivered).toEqual([
      {
        cid: "agent-1",
        content: `${VOICE_WORK_PREFIX}Run the full lint check`,
      },
    ]);
    const toolRes = upstreamReceived.find((m) => "toolResponse" in m)
      ?.toolResponse as {
      functionResponses?: Array<{
        id?: string;
        name?: string;
        response?: Record<string, unknown>;
      }>;
    };
    expect(toolRes?.functionResponses?.map((r) => r.name)).toEqual([
      "list_agents",
      "read_agent_reply",
      "send_to_agent",
    ]);
    expect(toolRes?.functionResponses?.[2]?.response?.ok).toBe(true);

    // 3. When the async agent finishes with a short reply, live mode announces via [AGENT_UPDATE_SHORT] (never clientContent).
    messages.push({
      role: "assistant",
      text: "Lint passed with zero warnings.",
    });
    live = {
      status: "idle",
      runId: null,
      liveText: "",
      generationKey: null,
      toolRunning: false,
      activity: null,
      replied_at: 1001,
    };
    notifyView();
    await waitFor(() =>
      upstreamReceived.some((m) => {
        const text = (m.realtimeInput as { text?: string } | undefined)?.text;
        return (
          typeof text === "string" && text.includes("[AGENT_UPDATE_SHORT]")
        );
      }),
    );
    expect(upstreamReceived.some((m) => "clientContent" in m)).toBe(false);
    const updateMsg = upstreamReceived.find((m) => {
      const text = (m.realtimeInput as { text?: string } | undefined)?.text;
      return typeof text === "string" && text.includes("[AGENT_UPDATE_SHORT]");
    });
    expect(
      (updateMsg?.realtimeInput as { text?: string } | undefined)?.text ?? "",
    ).toContain("Lint passed with zero warnings.");

    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("switching agents mid-call keeps voice connected, re-targets deliveries, and speaks only the newly selected agent", async () => {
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
        const rt = msg.realtimeInput as
          | { audio?: { data: string }; text?: string }
          | undefined;
        if (rt?.audio) {
          ws.send(
            JSON.stringify({
              serverContent: {
                inputTranscription: { text: "Check status." },
              },
            }),
          );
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

  const delivered: Array<{ cid: string; content: string }> = [];
  const agents: Record<
    string,
    {
      title: string;
      status: string;
      replied_at: number;
      msgs: VoiceMessageSnippet[];
    }
  > = {
    "agent-1": {
      title: "Alpha",
      status: "idle",
      replied_at: 1000,
      msgs: [{ role: "assistant", text: "Alpha initial reply." }],
    },
    "agent-2": {
      title: "Beta",
      status: "idle",
      replied_at: 2000,
      msgs: [{ role: "assistant", text: "Beta initial reply." }],
    },
  };

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 30,
    transcriptFlushMs: 40,
    listAgents: () =>
      Object.entries(agents).map(([id, a]) => ({
        id,
        title: a.title,
        status: a.status,
        queued: 0,
        replied_at: a.replied_at,
        cwd: "/tmp",
      })),
    getAgent: async (cid) => {
      const a = agents[cid];
      return a
        ? {
            id: cid,
            title: a.title,
            status: a.status,
            queued: 0,
            replied_at: a.replied_at,
            cwd: "/tmp",
          }
        : null;
    },
    recentMessages: async (cid) => [...(agents[cid]?.msgs ?? [])],
    deliver: async (cid, content) => {
      delivered.push({ cid, content });
      const a = agents[cid];
      if (a) {
        a.status = "running";
        setTimeout(() => {
          a.msgs.push({ role: "assistant", text: `Reply from ${a.title}.` });
          a.replied_at += 10;
          a.status = "idle";
        }, 50);
      }
      return "ok";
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
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&mode=relay`,
    );
    ws.onmessage = (ev) =>
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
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

    await waitFor(() =>
      received.some((m) => m.type === "state" && m.state === "ready"),
    );

    // Switch mid-call from agent-1 to agent-2 on the same live WebSocket!
    ws.send(JSON.stringify({ type: "switch", cid: "agent-2" }));
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === "switched" && m.cid === "agent-2" && m.title === "Beta",
      ),
    );
    expect(ws.readyState).toBe(WebSocket.OPEN);

    // Stray reply on old agent-1 must NOT be spoken!
    agents["agent-1"]!.msgs.push({
      role: "assistant",
      text: "Stale Alpha noise.",
    });
    agents["agent-1"]!.replied_at += 10;
    await new Promise((r) => setTimeout(r, 80));

    // Speaking now must deliver to agent-2 and speak ONLY Beta's reply!
    ws.send(new Int16Array([100, 200, 300, 400]).buffer);
    await waitFor(() =>
      received.some(
        (m) =>
          m.type === "transcript" &&
          m.role === "assistant" &&
          String(m.text).includes("Reply from Beta."),
      ),
    );

    expect(delivered).toEqual([
      { cid: "agent-2", content: "[voice] Check status." },
    ]);
    const spoken = received
      .filter((m) => m.type === "transcript" && m.role === "assistant")
      .map((m) => String(m.text));
    expect(spoken).toEqual(["Reply from Beta."]);
    expect(ws.readyState).toBe(WebSocket.OPEN);

    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("custom VoiceProvider plugs into /api/voice/status and /api/voice/ws without Gemini", async () => {
  let receivedConnect: VoiceConnectOptions | null = null;
  let audioReceived = 0;
  let connectionClosed = false;

  const customProvider: VoiceProvider = {
    capabilities: {
      id: "custom-voice",
      label: "Custom Voice",
      model: "custom-voice-v1",
      voices: ["Nova", "Orion"],
      defaultVoice: "Nova",
      modes: ["relay", "live"],
      inputSampleRate: 16000,
      outputSampleRate: 16000,
    },
    async isAvailable() {
      return true;
    },
    async connect(options, onEvent): Promise<VoiceBackendConnection> {
      receivedConnect = options;
      onEvent({ type: "ready" });
      return {
        sendAudio() {
          audioReceived++;
          if (audioReceived === 1) {
            onEvent({
              type: "transcript",
              role: "user",
              text: "check deployment status.",
            });
          }
        },
        sendText(text) {
          if (text.startsWith("[SPEAK]")) {
            const reply = text.replace(/^\[SPEAK\]\s*/, "");
            onEvent({ type: "transcript", role: "assistant", text: reply });
            onEvent({
              type: "audio",
              data: Buffer.from([10, 20, 30, 40]).toString("base64"),
              sampleRate: 16000,
            });
            onEvent({ type: "turnComplete" });
          }
        },
        sendToolResponses() {},
        close() {
          connectionClosed = true;
        },
      };
    },
  };

  const delivered: string[] = [];
  const messages: VoiceMessageSnippet[] = [];
  let status = "idle";
  let repliedAt: number | null = 1000;

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    providers: [customProvider],
    watchIntervalMs: 30,
    transcriptFlushMs: 40,
    listAgents: () => [
      {
        id: "agent-1",
        title: "CustomAgent",
        status,
        queued: 0,
        replied_at: repliedAt,
        cwd: "/tmp",
      },
    ],
    getAgent: async () => ({
      id: "agent-1",
      title: "CustomAgent",
      status,
      queued: 0,
      replied_at: repliedAt,
      cwd: "/tmp",
    }),
    recentMessages: async () => [...messages],
    deliver: async (_cid, content) => {
      delivered.push(content);
      status = "running";
      setTimeout(() => {
        messages.push({
          role: "assistant",
          text: "Deployment is healthy on custom voice.",
        });
        repliedAt = Date.now() / 1000;
        status = "idle";
      }, 40);
      return "msg-custom-1";
    },
  });

  // 1. Verify /api/voice/status advertises the custom provider and capabilities.
  const statusRes = await (
    router as unknown as { dispatch(ex: unknown): Promise<Response> }
  ).dispatch(exchange("/api/voice/status", { operator: true }));
  expect(statusRes.status).toBe(200);
  const statusBody = (await statusRes.json()) as {
    available: boolean;
    provider: string;
    model: string;
    voices: string[];
    providers: Array<Record<string, unknown>>;
  };
  expect(statusBody.available).toBe(true);
  expect(statusBody.provider).toBe("custom-voice");
  expect(statusBody.model).toBe("custom-voice-v1");
  expect(statusBody.voices).toEqual(["Nova", "Orion"]);
  expect(statusBody.providers).toEqual([
    {
      id: "custom-voice",
      label: "Custom Voice",
      model: "custom-voice-v1",
      available: true,
      voices: ["Nova", "Orion"],
      defaultVoice: "Nova",
      modes: ["relay", "live"],
      inputSampleRate: 16000,
      outputSampleRate: 16000,
    },
  ]);

  // 2. Verify a full WebSocket voice turn runs end-to-end with zero Gemini code.
  const srv = startServer({
    websocket: voice.websocket,
    logger: { log() {} } as never,
    handler: async (ex) => {
      ex.state.auth_method = "local";
      try {
        return await (
          router as unknown as { dispatch(ex: unknown): Promise<Response> }
        ).dispatch(ex);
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
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&provider=custom-voice&voice=Nova`,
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
    expect(receivedConnect).not.toBeNull();
    expect(receivedConnect!.voice).toBe("Nova");
    expect(receivedConnect!.mode).toBe("relay");
    expect(
      received.some(
        (m) =>
          m.type === "state" &&
          m.state === "ready" &&
          m.provider === "custom-voice",
      ),
    ).toBe(true);

    ws.send(new Int16Array([100, 200, 300, 400]).buffer);
    await waitFor(() => received.some((m) => m.type === "turnComplete"));

    expect(audioReceived).toBe(1);
    expect(delivered).toEqual(["[voice] check deployment status."]);
    expect(
      received
        .filter((m) => m.type === "transcript" && m.role === "assistant")
        .map((m) => m.text),
    ).toEqual(["Deployment is healthy on custom voice."]);
    const audioFrames = received.filter((m) => m.type === "audio");
    expect(audioFrames.length).toBe(1);
    expect(audioFrames[0]!.sampleRate).toBe(16000);

    ws.close(1000, "test complete");
    await waitFor(() => connectionClosed);
  } finally {
    await voice.close();
    await srv.close();
  }
});

test("live mode persists chronological turns via recordVoiceTurn without triggering deliver or re-announcing AGENT_UPDATE, and handles IN_PROGRESS thinking", async () => {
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

  const subscribers = new Set<() => void>();
  const notifyView = () => {
    for (const fn of subscribers) fn();
  };
  const delivered: Array<{ cid: string; content: string }> = [];
  const recorded: Array<{
    cid: string;
    role: "user" | "assistant";
    text: string;
  }> = [];
  const messages: VoiceMessageSnippet[] = [
    { role: "assistant", text: "Initial repo summary." },
  ];

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 60,
    livePollIntervalMs: 30,
    listAgents: () => [
      {
        id: "agent-1",
        title: "recurse",
        status: "idle",
        queued: 0,
        replied_at: 1000,
        cwd: "/repo/app",
      },
    ],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status: "idle",
      queued: 0,
      replied_at: 1000,
      cwd: "/repo/app",
    }),
    subscribe: (_cid, listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    recentMessages: async () => [...messages],
    deliver: async (cid, content) => {
      delivered.push({ cid, content });
      messages.push({ role: "user", text: content });
      notifyView();
      return "deliv-1";
    },
    recordVoiceTurn: async (cid, role, text) => {
      recorded.push({ cid, role, text });
      messages.push({ role, text });
      notifyView();
      return true;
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
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&mode=live`,
    );
    ws.onmessage = (ev) =>
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    const waitFor = (pred: () => boolean, timeoutMs = 2000): Promise<void> =>
      new Promise((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (pred()) return resolve();
          if (Date.now() - start > timeoutMs)
            return reject(
              new Error(
                `Timed out; recorded=${JSON.stringify(recorded)} events=${JSON.stringify(received)}`,
              ),
            );
          setTimeout(check, 15);
        };
        check();
      });

    await waitFor(() =>
      received.some(
        (m) =>
          m.type === "state" &&
          m.state === "ready" &&
          m.mode === "live" &&
          m.thinking === "low",
      ),
    );

    // Verify default Live setup sends thinkingLevel: LOW + NON_BLOCKING tools.
    const setupMsg = upstreamReceived.find((m) => "setup" in m)?.setup as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
      tools?: Array<{
        functionDeclarations?: Array<{ name?: string; behavior?: string }>;
      }>;
    };
    expect(setupMsg?.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: "LOW",
    });
    expect(
      setupMsg?.tools?.[0]?.functionDeclarations?.map((d) => d.behavior),
    ).toEqual(["NON_BLOCKING", "NON_BLOCKING", "NON_BLOCKING"]);

    // 1. Multi-segment Live turn with IN_PROGRESS tool call -> persists ONCE on IDLE,
    // never triggers deliver, and never loops back as [AGENT_UPDATE].
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "Which agents are running?" },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "Let me check." },
          turnComplete: true,
          interactionStatus: "IN_PROGRESS",
        },
      }),
    );
    await waitFor(() =>
      received.some((m) => m.type === "turnComplete" && m.idle === false),
    );
    // Must NOT persist prematurely while IN_PROGRESS!
    expect(recorded).toEqual([]);

    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "Everything is idle right now." },
          turnComplete: true,
          interactionStatus: "IDLE",
        },
      }),
    );
    await waitFor(() =>
      received.some((m) => m.type === "turnComplete" && m.idle === true),
    );
    expect(delivered).toEqual([]);
    expect(recorded).toEqual([
      { cid: "agent-1", role: "user", text: "Which agents are running?" },
      {
        cid: "agent-1",
        role: "assistant",
        text: "Let me check. Everything is idle right now.",
      },
    ]);

    // Give watcher polls time to run — Live's own persisted reply must NOT trigger [AGENT_UPDATE]!
    await new Promise((r) => setTimeout(r, 140));
    expect(
      upstreamReceived.some((m) =>
        String(
          (m.realtimeInput as { text?: string } | undefined)?.text ?? "",
        ).includes("[AGENT_UPDATE]"),
      ),
    ).toBe(false);

    // 2. When Live delegates via send_to_agent, it delivers [voice-work] AND
    // still persists the operator's real spoken words as role: "user".
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "Run the unit tests." },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "I'll run the tests now." },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "call-1",
              name: "send_to_agent",
              args: { message: "Run the unit tests." },
            },
          ],
        },
      }),
    );
    await waitFor(() => delivered.length === 1);
    expect(delivered[0]).toEqual({
      cid: "agent-1",
      content: "[voice-work] Run the unit tests.",
    });
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          turnComplete: true,
          interactionStatus: "IDLE",
        },
      }),
    );
    await waitFor(() => recorded.length === 4);
    expect(recorded[2]).toEqual({
      cid: "agent-1",
      role: "user",
      text: "Run the unit tests.",
    });
    expect(recorded[3]).toEqual({
      cid: "agent-1",
      role: "assistant",
      text: "I'll run the tests now.",
    });

    // 3. Acoustic self-echo matching what Live just spoke is NOT persisted as a user turn.
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "I'll run the tests now" },
          turnComplete: true,
          interactionStatus: "IDLE",
        },
      }),
    );
    await waitFor(
      () =>
        received.filter((m) => m.type === "turnComplete" && m.idle === true)
          .length >= 3,
    );
    expect(recorded.length).toBe(4);

    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("recurse.note voice turns project chronologically as operator user and assistant rows", () => {
  const userEntry = {
    id: 10 as never,
    conversationId: 1 as never,
    kind: "recurse.note",
    model: [
      {
        role: "user" as const,
        content: stampMessage(
          { content: "Summarize the diff.", origin: "operator" },
          "agent-1",
        ),
        timestamp: 1700000000000,
      },
    ],
  };
  const assistantEntry = {
    id: 11 as never,
    conversationId: 1 as never,
    kind: "recurse.note",
    model: [
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Two files changed." }],
        api: "google-generative-ai" as const,
        provider: "google" as const,
        model: "gemini-4-live",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop" as const,
        timestamp: 1700000001000,
      },
    ],
  };
  const projected = projectionEntries([userEntry, assistantEntry], rowState());
  expect(projected.length).toBe(2);
  expect(projected[0]!.kind).toBe("recurse.note");
  expect(projected[1]!.kind).toBe("recurse.note");
  const userBlocks = entryRows(projected[0]!.id, projected[0]!).rows;
  const assistantBlocks = entryRows(projected[1]!.id, projected[1]!).rows;
  expect(userBlocks).toHaveLength(1);
  expect(userBlocks[0]!.kind).toBe("text");
  expect(userBlocks[0]!.role).toBe("user");
  expect(userBlocks[0]!.origin).toBe("operator");
  expect(userBlocks[0]!.text).toContain("Summarize the diff.");
  expect(assistantBlocks).toHaveLength(1);
  expect(assistantBlocks[0]!.kind).toBe("text");
  expect(assistantBlocks[0]!.role).toBe("assistant");
  expect(assistantBlocks[0]!.origin).toBe("assistant");
  expect(assistantBlocks[0]!.text).toBe("Two files changed.");
});

test("live mode seeds 20 rich context messages on connect, 12 on switch, and propagates thinking levels to Gemini Live", async () => {
  // Pure helper budget checks: 20 normal messages all fit; 24 huge 1,500-char messages
  // cap total <= 12,000 chars while keeping last 6 up to 1,200 chars and earlier <= 450 chars.
  const mediumMsgs: VoiceMessageSnippet[] = Array.from(
    { length: 24 },
    (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `turn-${i + 1} summary text`,
    }),
  );
  const formattedMedium = formatLiveContextMessages(mediumMsgs, 12_000, 20);
  expect(formattedMedium.length).toBe(20);
  expect(formattedMedium[0]).toContain("turn-5 ");
  expect(formattedMedium.at(-1)).toContain("turn-24 ");

  const longMsgs: VoiceMessageSnippet[] = Array.from(
    { length: 24 },
    (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `turn-${i + 1} ` + "x".repeat(1500),
    }),
  );
  const formattedConnect = formatLiveContextMessages(longMsgs, 12_000, 20);
  expect(formattedConnect.length).toBeGreaterThanOrEqual(15);
  expect(formattedConnect.length).toBeLessThanOrEqual(20);
  expect(formattedConnect[0]!.length).toBeLessThanOrEqual(465);
  expect(formattedConnect.at(-1)).toContain("turn-24 ");
  expect(formattedConnect.at(-1)!.length).toBeGreaterThan(1000);
  expect(formattedConnect.at(-1)!.length).toBeLessThanOrEqual(1220);
  expect(formattedConnect.join("\n").length).toBeLessThanOrEqual(12_000);

  const instruction = buildLiveSystemInstruction(
    {
      id: "agent-1",
      title: "Alpha",
      status: "idle",
      queued: 0,
      replied_at: 1000,
      cwd: "/workspace/alpha",
    },
    mediumMsgs,
    [
      {
        id: "agent-1",
        title: "Alpha",
        status: "idle",
        queued: 0,
        replied_at: 1000,
        cwd: "/workspace/alpha",
      },
      {
        id: "agent-busy",
        title: "Deployer",
        status: "running",
        queued: 0,
        replied_at: 1000,
        cwd: "/workspace/deploy",
      },
    ],
  );
  expect(instruction).toContain("/workspace/alpha");
  expect(instruction).toContain("Deployer");
  expect(instruction).toContain("(20 messages)");

  const switchNote = buildLiveContextSwitchNote(
    {
      id: "agent-2",
      title: "Beta",
      status: "running",
      queued: 0,
      replied_at: 2000,
      cwd: "/workspace/beta",
      activity: "editing code",
    },
    "agent-2",
    longMsgs,
  );
  expect(switchNote).toContain("[CONTEXT_SWITCH]");
  expect(switchNote).toContain("/workspace/beta");
  expect(switchNote).toContain("editing code");
  expect(switchNote.length).toBeLessThanOrEqual(6_400);

  // Live WebSocket checks: connect fetches 20, switch fetches 12, thinking=medium & thinking=minimal propagate.
  const upstreamSetups: Array<Record<string, unknown>> = [];
  const upstreamTexts: string[] = [];
  const recentLimits: Array<{ cid: string; limit: number }> = [];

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
          upstreamSetups.push(msg.setup as Record<string, unknown>);
          ws.send(JSON.stringify({ setupComplete: {} }));
        }
        const text = (msg.realtimeInput as { text?: string } | undefined)?.text;
        if (typeof text === "string") upstreamTexts.push(text);
      },
    },
  });

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 5000,
    listAgents: () => [
      {
        id: "agent-1",
        title: "Alpha",
        status: "idle",
        queued: 0,
        replied_at: 1000,
        cwd: "/repo/a",
      },
      {
        id: "agent-2",
        title: "Beta",
        status: "idle",
        queued: 0,
        replied_at: 2000,
        cwd: "/repo/b",
      },
    ],
    getAgent: async (cid) => ({
      id: cid,
      title: cid === "agent-1" ? "Alpha" : "Beta",
      status: "idle",
      queued: 0,
      replied_at: 1000,
      cwd: cid === "agent-1" ? "/repo/a" : "/repo/b",
    }),
    recentMessages: async (cid, limit) => {
      recentLimits.push({ cid, limit });
      return Array.from({ length: limit }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        text: `${cid} message ${i + 1}`,
      }));
    },
    deliver: async () => "ok",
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
    const openAndWaitReady = async (qs: string) => {
      const received: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/voice/ws?${qs}`);
      ws.onmessage = (ev) =>
        received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () => {
          if (received.some((m) => m.type === "state" && m.state === "ready"))
            return resolve();
          if (Date.now() - start > 2000)
            return reject(new Error(`Timed out: ${JSON.stringify(received)}`));
          setTimeout(check, 15);
        };
        check();
      });
      return { ws, received };
    };

    // 1. thinking=medium -> thinkingLevel: MEDIUM + NON_BLOCKING tools + 20 connect messages + 12 switch messages
    const s1 = await openAndWaitReady("cid=agent-1&mode=live&thinking=medium");
    expect(recentLimits[0]).toEqual({ cid: "agent-1", limit: 20 });
    const setupMedium = upstreamSetups[0] as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
      tools?: Array<{
        functionDeclarations?: Array<{ behavior?: string }>;
      }>;
      systemInstruction?: { parts?: Array<{ text?: string }> };
    };
    expect(setupMedium.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: "MEDIUM",
    });
    expect(
      setupMedium.tools?.[0]?.functionDeclarations?.map((d) => d.behavior),
    ).toEqual(["NON_BLOCKING", "NON_BLOCKING", "NON_BLOCKING"]);
    expect(setupMedium.systemInstruction?.parts?.[0]?.text).toContain(
      "agent-1 message 20",
    );

    s1.ws.send(JSON.stringify({ type: "switch", cid: "agent-2" }));
    await new Promise<void>((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (upstreamTexts.some((t) => t.includes("[CONTEXT_SWITCH]")))
          return resolve();
        if (Date.now() - start > 2000) return reject(new Error("no switch"));
        setTimeout(check, 15);
      };
      check();
    });
    expect(
      recentLimits.some((r) => r.cid === "agent-2" && r.limit === 12),
    ).toBe(true);
    const swText = upstreamTexts.find((t) => t.includes("[CONTEXT_SWITCH]"))!;
    expect(swText).toContain("agent-2 message 12");
    expect(swText).toContain("/repo/b");
    s1.ws.close(1000, "done");

    // 2. thinking=minimal -> thinkingLevel: MINIMAL and standard (non-NON_BLOCKING) tools
    const s2 = await openAndWaitReady("cid=agent-1&mode=live&thinking=minimal");
    const setupMinimal = upstreamSetups[1] as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
      tools?: Array<{
        functionDeclarations?: Array<{ behavior?: string }>;
      }>;
    };
    expect(setupMinimal.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: "MINIMAL",
    });
    expect(
      setupMinimal.tools?.[0]?.functionDeclarations?.every(
        (d) => d.behavior === undefined,
      ),
    ).toBe(true);
    s2.ws.close(1000, "done");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("option A: voice-as-main delivers [voice-work], keeps user utterance, never lets filler notes mask worker replies, and tags short vs detailed updates", async () => {
  expect(isShortAgentUpdate("All 14 tests passed.")).toBe(true);
  expect(isShortAgentUpdate("Fixed routes.ts. All tests pass.")).toBe(true);
  expect(isShortAgentUpdate("One. Two. Three sentences here.")).toBe(false);
  expect(isShortAgentUpdate("x".repeat(221))).toBe(false);
  expect(isShortAgentUpdate("Patch:\n```ts\nconst x = 1;\n```")).toBe(false);

  const agent = {
    id: "agent-1",
    title: "recurse",
    status: "idle",
    queued: 0,
    replied_at: 1000,
    cwd: "/repo/recurse",
  };
  const instruction = buildLiveSystemInstruction(agent, []);
  expect(instruction).toContain("first person");
  expect(instruction).toContain("[AGENT_UPDATE_SHORT]");
  expect(instruction).toContain("[AGENT_UPDATE]");
  expect(instruction).toContain("read_agent_reply");

  const upstreamTexts: string[] = [];
  let upstreamSocket: { send(data: string): void } | null = null;
  const mockUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) =>
      server.upgrade(req)
        ? undefined
        : new Response("upgrade required", { status: 426 }),
    websocket: {
      open: (ws) => {
        upstreamSocket = ws;
      },
      message: (ws, raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
        const text = (msg.realtimeInput as { text?: string } | undefined)?.text;
        if (typeof text === "string") upstreamTexts.push(text);
      },
    },
  });

  const subscribers = new Set<() => void>();
  const notifyView = () => subscribers.forEach((fn) => fn());
  const timeline: string[] = [];
  const messages: VoiceMessageSnippet[] = [
    { role: "assistant", text: "Prior coding reply." },
  ];
  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    watchIntervalMs: 5000,
    livePollIntervalMs: 30,
    listAgents: () => [agent],
    getAgent: async () => agent,
    subscribe: (_cid, listener) => (
      subscribers.add(listener),
      () => subscribers.delete(listener)
    ),
    recentMessages: async (_cid, limit) => messages.slice(-limit),
    deliver: async (_cid, content) => {
      timeline.push(`deliver:${content}`);
      messages.push({ role: "user", text: content });
      agent.status = "running";
      notifyView();
      return "deliv-opt-a";
    },
    recordVoiceTurn: async (_cid, role, text) => {
      timeline.push(`record:${role}:${text}`);
      messages.push({ role, text, fromVoice: true });
      notifyView();
      return true;
    },
  });
  const srv = startServer({
    websocket: voice.websocket,
    logger: { log() {} } as never,
    handler: async (ex) => {
      ex.state.auth_method = "local";
      return await (
        router as unknown as { dispatch(e: unknown): Promise<Response> }
      ).dispatch(ex);
    },
  });

  try {
    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&mode=live`,
    );
    ws.onmessage = (ev) =>
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    const waitFor = (pred: () => boolean) =>
      new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = () =>
          pred()
            ? resolve()
            : Date.now() - start > 2000
              ? reject(
                  new Error(
                    `Timed out: ${JSON.stringify({ timeline, upstreamTexts })}`,
                  ),
                )
              : setTimeout(check, 15);
        check();
      });

    await waitFor(() =>
      received.some((m) => m.type === "state" && m.state === "ready"),
    );

    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "Check why the build is failing" },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "call-opt-a",
              name: "send_to_agent",
              args: { message: "Inspect the failing build logs." },
            },
          ],
        },
      }),
    );
    await waitFor(() =>
      timeline.includes("deliver:[voice-work] Inspect the failing build logs."),
    );
    expect(timeline[0]).toBe("record:user:Check why the build is failing");
    expect(timeline[1]).toBe(
      "deliver:[voice-work] Inspect the failing build logs.",
    );

    messages.push(
      {
        role: "assistant",
        text: "The TypeScript build failed on a missing import in routes.ts.",
      },
      { role: "user", text: "Still checking?", fromVoice: true },
      { role: "assistant", text: "Let me check...", fromVoice: true },
      { role: "user", text: "Any luck?", fromVoice: true },
      { role: "assistant", text: "Almost there, hang on.", fromVoice: true },
    );
    agent.status = "idle";
    notifyView();

    await waitFor(() =>
      upstreamTexts.some((t) => t.startsWith("[AGENT_UPDATE_SHORT]")),
    );
    expect(
      upstreamTexts.find((t) => t.startsWith("[AGENT_UPDATE_SHORT]")),
    ).toContain("missing import in routes.ts.");

    const longReply =
      "I audited all six modules in src/web/voice and fixed three separate regressions. " +
      "First, durable_rows.ts preserves recurse.note kind metadata for transcript queries. " +
      "Second, routes.ts filters out fromVoice notes across an 8-message polling window. " +
      "Third, thread-render.ts folds voice-work turns inside a collapsible disclosure.";
    messages.push(
      { role: "assistant", text: longReply },
      {
        role: "assistant",
        text: "One second while I wrap up.",
        fromVoice: true,
      },
    );
    notifyView();

    await waitFor(() =>
      upstreamTexts.some((t) => t.startsWith("[AGENT_UPDATE] ")),
    );
    const detailed = upstreamTexts.find((t) =>
      t.startsWith("[AGENT_UPDATE] "),
    )!;
    expect(detailed).toContain("I audited all six modules");
    expect(detailed).not.toContain("[AGENT_UPDATE_SHORT]");
    ws.close(1000, "test complete");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});
