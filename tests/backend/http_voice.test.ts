import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { startServer } from "../../src/server";
import { Router, jsonResponse } from "../../src/web/router";
import {
  VOICE_WORK_PREFIX,
  buildLiveContextSwitchNote,
  buildLiveSystemInstruction,
  describeVoiceActivity,
  formatLiveContextMessages,
  isShortAgentUpdate,
  registerVoiceRoutes,
  stripForSpeech,
  type VoiceBackendConnection,
  type VoiceConnectOptions,
  type VoiceLiveState,
  type VoiceMessageSnippet,
  type VoiceProvider,
  type VoiceTurnMeta,
} from "../../src/web/voice";
import {
  projectionEntries,
  rowState,
} from "../../src/agents/durable/durable_rows";
import { entryRows } from "../../src/agents/view/entry_rows";
import { stampMessage } from "../../src/agents/runtime";
import { switchoverWorld } from "./fixtures/durable_host/host";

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
    upgrade: opts.upgrade
      ? (((_data?: unknown) => true) as (data?: unknown) => boolean)
      : undefined,
  };
}

function waitFor(
  pred: () => boolean,
  timeoutMs = 2500,
  label = "condition",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      if (pred()) return resolve();
      if (Date.now() - start > timeoutMs)
        return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(check, 15);
    };
    check();
  });
}

test("voice status requires operator auth and reports Live capabilities without exposing key", async () => {
  const { router } = makeRouter(true);
  const dispatch = (ex: unknown) =>
    (
      router as unknown as { dispatch(ex: unknown): Promise<Response> }
    ).dispatch(ex);

  const okRes = await dispatch(
    exchange("/api/voice/status", { operator: true }),
  );
  expect(okRes.status).toBe(200);
  const body = (await okRes.json()) as Record<string, unknown>;
  expect(body.available).toBe(true);
  expect(body.model).toBe("gemini-4-live");
  expect(Array.isArray(body.voices)).toBe(true);
  expect((body.voices as string[]).length).toBe(8);
  expect(body.modes).toBeUndefined();
  expect(body.thinkingLevels).toEqual(["minimal", "low", "medium", "high"]);
  expect(body.defaultThinkingLevel).toBe("low");
  expect(JSON.stringify(body)).not.toContain("test-key");

  await expect(
    dispatch(exchange("/api/voice/status", { operator: false })),
  ).rejects.toThrow("operator authentication required");

  await expect(
    dispatch(
      exchange("/api/voice/status", { operator: true, agentMarker: true }),
    ),
  ).rejects.toThrow("operator authentication required");
});

test("voice websocket enforces operator auth and same-origin and parses cid, voice, thinking", async () => {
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

  const upgrade = async (qs: string) => {
    let data: unknown = null;
    const ex = exchange(`/api/voice/ws?${qs}`, {
      operator: true,
      host: "127.0.0.1:8787",
      origin: "http://127.0.0.1:8787",
      upgrade: true,
    });
    ex.upgrade = (d: unknown) => {
      data = d;
      return true;
    };
    const res = await dispatch(ex);
    expect(res.status).toBe(101);
    return data;
  };

  expect(await upgrade("cid=abc123&voice=Puck&thinking=medium")).toEqual({
    kind: "voice",
    cid: "abc123",
    voice: "Puck",
    thinking: "medium",
  });

  expect(await upgrade("cid=abc123&voice=InvalidVoice&thinking=ultra")).toEqual(
    {
      kind: "voice",
      cid: "abc123",
      voice: "Aoede",
    },
  );
});

test("pure Live helpers classify activity, format spoken text, and bound context windows", () => {
  expect(describeVoiceActivity(undefined, false)).toEqual({
    activity: "thinking",
    toolRunning: false,
  });
  expect(describeVoiceActivity(undefined, true)).toEqual({
    activity: "running a command",
    toolRunning: true,
  });
  expect(
    describeVoiceActivity(
      { tools: [{ name: "edit", status: "running" }] },
      false,
    ),
  ).toEqual({ activity: "editing code", toolRunning: true });
  expect(
    describeVoiceActivity(
      { tools: [{ name: "read", status: "running" }] },
      false,
    ),
  ).toEqual({ activity: "reading code", toolRunning: true });

  expect(
    stripForSpeech("Check [routes.ts](src/routes.ts) and **run** `bun test`"),
  ).toBe("Check routes.ts and run bun test");

  expect(isShortAgentUpdate("All 14 tests passed.")).toBe(true);
  expect(isShortAgentUpdate("Done.")).toBe(true);
  expect(isShortAgentUpdate("One. Two. Three sentences here.")).toBe(false);
  expect(isShortAgentUpdate("x".repeat(221))).toBe(false);
  expect(isShortAgentUpdate("Patch:\n```ts\nconst x = 1;\n```")).toBe(false);

  const longMsgs: VoiceMessageSnippet[] = Array.from(
    { length: 44 },
    (_, i) => ({
      id: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `turn-${i + 1} ${"x".repeat(2600)}`,
    }),
  );
  const formatted = formatLiveContextMessages(longMsgs, 32_000, 40);
  expect(formatted.length).toBeGreaterThanOrEqual(20);
  expect(formatted.length).toBeLessThanOrEqual(40);
  expect(formatted.join("\n").length).toBeLessThanOrEqual(32_000);
  expect(formatted.at(-1)).toContain("turn-44 ");

  const instruction = buildLiveSystemInstruction(
    {
      id: "agent-1",
      title: "Alpha",
      status: "idle",
      queued: 0,
      replied_at: 1000,
      cwd: "/workspace/alpha",
    },
    longMsgs.slice(0, 4),
    [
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
  expect(instruction).toContain("[AGENT_UPDATE_SHORT]");
  expect(instruction).toContain("short: true");
  expect(instruction).not.toContain("{ ok: true, queued: true }");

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
  expect(switchNote.length).toBeLessThanOrEqual(14_600);
});

test("event-driven EntryId Live session: delayed NON_BLOCKING send_to_agent, mid-wait turns, unsolicited updates, and JSONL logging", async () => {
  const upstreamReceived: Array<Record<string, unknown>> = [];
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
        upstreamReceived.push(msg);
        if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
        const text = (msg.realtimeInput as { text?: string } | undefined)?.text;
        if (typeof text === "string") upstreamTexts.push(text);
      },
    },
  });

  const dir = await mkdtemp(join(tmpdir(), "voice-log-"));
  const logFile = join(dir, "voice.jsonl");
  const subscribers = new Set<() => void>();
  const notifyView = () => subscribers.forEach((fn) => fn());

  let nextId = 1;
  const messages: VoiceMessageSnippet[] = [
    { id: nextId++, role: "assistant", text: "Initial summary." },
  ];
  let liveState: VoiceLiveState = {
    status: "idle",
    toolRunning: false,
    activity: null,
    replied_at: 1000,
  };
  let recentCalls = 0;
  const delivered: Array<{ cid: string; content: string }> = [];
  const recorded: Array<{
    cid: string;
    role: "user" | "assistant";
    text: string;
    meta?: VoiceTurnMeta;
  }> = [];
  const contexts: Array<{ cid: string; summary: string }> = [];

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    statusIntervalMs: 30,
    logFile,
    listAgents: () => [
      {
        id: "agent-1",
        title: "recurse",
        status: liveState.status,
        queued: 0,
        replied_at: 1000,
        cwd: "/repo/app",
      },
    ],
    getAgent: async () => ({
      id: "agent-1",
      title: "recurse",
      status: liveState.status,
      queued: 0,
      replied_at: 1000,
      cwd: "/repo/app",
    }),
    workspaceContext: async () => ({
      instructions: "Always run pytest before pushing.",
      memories: "[local] Build quirk: use copyfile backend on NFS.",
    }),
    liveState: async () => ({ ...liveState }),
    subscribe: (_cid, listener) => {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    recentMessages: async (_cid, limit) => {
      recentCalls++;
      return messages.slice(-limit);
    },
    deliver: async (cid, content) => {
      delivered.push({ cid, content });
      messages.push({ id: nextId++, role: "user", text: content });
      liveState = {
        status: "running",
        toolRunning: true,
        activity: "running a command",
        replied_at: 1000,
      };
      notifyView();
      return "deliv-1";
    },
    recordVoiceTurn: async (cid, role, text, meta) => {
      recorded.push({ cid, role, text, meta });
      messages.push({ id: nextId++, role, text, fromVoice: true });
      notifyView();
      return true;
    },
    recordVoiceContext: async (cid, summary) => {
      contexts.push({ cid, summary });
      return true;
    },
  });

  const srv = startServer({
    websocket: voice.websocket,
    logger: { log() {} } as never,
    handler: async (ex) => {
      ex.state.auth_method = "local";
      try {
        return await (
          router as unknown as { dispatch(e: unknown): Promise<Response> }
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
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1`,
    );
    ws.onmessage = (ev) =>
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);

    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === "state" && m.state === "ready" && m.thinking === "low",
        ),
      2000,
      "ready",
    );

    // 1. Setup sends thinkingLevel: LOW + NON_BLOCKING tools + workspace context.
    const setupMsg = upstreamReceived.find((m) => "setup" in m)?.setup as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
      systemInstruction?: { parts?: Array<{ text?: string }> };
      tools?: Array<{
        functionDeclarations?: Array<{ behavior?: string }>;
      }>;
    };
    expect(setupMsg?.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: "LOW",
    });
    expect(
      setupMsg?.tools?.[0]?.functionDeclarations?.map((d) => d.behavior),
    ).toEqual([
      "NON_BLOCKING",
      "NON_BLOCKING",
      "NON_BLOCKING",
      "NON_BLOCKING",
      "NON_BLOCKING",
      "NON_BLOCKING",
    ]);
    const sysText = setupMsg?.systemInstruction?.parts?.[0]?.text ?? "";
    expect(sysText).toContain("Always run pytest before pushing.");
    expect(sysText).toContain("use copyfile backend on NFS.");
    expect(sysText).toContain("list_files");
    expect(sysText).toContain("send_to_agent");

    // 2. Zero idle polling: once ready and idle, recentMessages is NOT polled.
    await new Promise((r) => setTimeout(r, 40));
    const idleBaseline = recentCalls;
    await new Promise((r) => setTimeout(r, 120));
    expect(recentCalls).toBe(idleBaseline);

    // 3. Multi-segment Live turn with IN_PROGRESS -> IDLE persists once with turnId,
    // never triggers deliver or [AGENT_UPDATE].
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "What is the status?" },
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
    await waitFor(
      () => received.some((m) => m.type === "turnComplete" && m.idle === false),
      2000,
      "IN_PROGRESS turnComplete",
    );
    expect(recorded).toEqual([]);

    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "All clear right now." },
          turnComplete: true,
          interactionStatus: "IDLE",
        },
      }),
    );
    await waitFor(
      () => received.some((m) => m.type === "turnComplete" && m.idle === true),
      2000,
      "IDLE turnComplete",
    );
    const tcEvent = received.find(
      (m) => m.type === "turnComplete" && m.idle === true,
    )!;
    expect(typeof tcEvent.turnId).toBe("string");
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toEqual({
      cid: "agent-1",
      role: "user",
      text: "What is the status?",
      meta: {
        provider: "voice",
        model: "gemini-4-live",
        turnId: tcEvent.turnId as string,
      },
    });
    expect(recorded[1]).toEqual({
      cid: "agent-1",
      role: "assistant",
      text: "Let me check. All clear right now.",
      meta: {
        provider: "voice",
        model: "gemini-4-live",
        turnId: tcEvent.turnId as string,
      },
    });
    expect(upstreamTexts).toEqual([]);

    // 4. Delayed NON_BLOCKING send_to_agent: flushes ONLY user buffer before deliver,
    // holds toolResponse while keeping assistant buffer intact until turnComplete,
    // persists mid-wait exchanges immediately, and resolves pending toolResponse on completion.
    const recordedBeforeTool = recorded.length;
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "Run the tests." },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "On it — running tests." },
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
              args: { message: "Run bun test" },
            },
          ],
        },
      }),
    );
    await waitFor(() => delivered.length === 1, 2000, "deliver");
    expect(contexts.length).toBeGreaterThanOrEqual(1);
    expect(contexts[0]!.cid).toBe("agent-1");
    expect(contexts[0]!.summary).toContain("User: What is the status?");
    expect(contexts[0]!.summary).toContain(
      "Voice: Let me check. All clear right now.",
    );
    expect(contexts[0]!.summary).toContain("User: Run the tests.");
    expect(delivered[0]).toEqual({
      cid: "agent-1",
      content: `${VOICE_WORK_PREFIX}Run bun test`,
    });
    // Only the user buffer flushed before deliver; assistant confirmation stays buffered.
    expect(recorded.slice(recordedBeforeTool)).toHaveLength(1);
    expect(recorded[recordedBeforeTool]!.role).toBe("user");
    expect(recorded[recordedBeforeTool]!.text).toBe("Run the tests.");
    const sendTurnId = recorded[recordedBeforeTool]!.meta?.turnId;
    expect(typeof sendTurnId).toBe("string");

    // NO immediate toolResponse is sent for NON_BLOCKING send_to_agent.
    await new Promise((r) => setTimeout(r, 40));
    expect(upstreamReceived.some((m) => "toolResponse" in m)).toBe(false);

    await waitFor(
      () =>
        received.some(
          (m) => m.type === "working" && m.activity === "running a command",
        ),
      2000,
      "working event",
    );

    // Spoken confirmation finishes with IN_PROGRESS while tool is pending -> persists under same turnId.
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          turnComplete: true,
          interactionStatus: "IN_PROGRESS",
        },
      }),
    );
    await waitFor(
      () =>
        received.some(
          (m) =>
            m.type === "turnComplete" &&
            m.idle === true &&
            m.turnId === sendTurnId,
        ),
      2000,
      "confirmation turnComplete",
    );
    expect(recorded.slice(recordedBeforeTool)).toHaveLength(2);
    expect(recorded[recordedBeforeTool + 1]).toEqual({
      cid: "agent-1",
      role: "assistant",
      text: "On it — running tests.",
      meta: {
        provider: "voice",
        model: "gemini-4-live",
        turnId: sendTurnId,
      },
    });

    // Mid-wait conversational exchange with IN_PROGRESS persists immediately instead of piling up.
    const recordedBeforeMidWait = recorded.length;
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "What is two plus two?" },
        },
      }),
    );
    upstreamSocket!.send(
      JSON.stringify({
        serverContent: {
          outputTranscription: { text: "Four." },
          turnComplete: true,
          interactionStatus: "IN_PROGRESS",
        },
      }),
    );
    await waitFor(
      () => recorded.length >= recordedBeforeMidWait + 2,
      2000,
      "mid-wait turn persisted",
    );
    expect(recorded[recordedBeforeMidWait]!.text).toBe("What is two plus two?");
    expect(recorded[recordedBeforeMidWait + 1]!.text).toBe("Four.");
    expect(recorded[recordedBeforeMidWait]!.meta?.turnId).not.toBe(sendTurnId);
    expect(upstreamReceived.some((m) => "toolResponse" in m)).toBe(false);

    // 5. Worker completion resolves the pending send_to_agent toolResponse (no [AGENT_UPDATE_SHORT]).
    messages.push(
      { id: nextId++, role: "assistant", text: "Done." },
      { id: nextId++, role: "assistant", text: "Hold on.", fromVoice: true },
    );
    liveState = { status: "idle", toolRunning: false, activity: null };
    notifyView();

    await waitFor(
      () => upstreamReceived.some((m) => "toolResponse" in m),
      2000,
      "delayed send_to_agent toolResponse",
    );
    const toolResMsg = upstreamReceived.find((m) => "toolResponse" in m)!
      .toolResponse as {
      functionResponses: Array<{
        id?: string;
        name?: string;
        response?: Record<string, unknown>;
      }>;
    };
    expect(toolResMsg.functionResponses).toEqual([
      {
        id: "call-1",
        name: "send_to_agent",
        response: { ok: true, short: true, result: "Done." },
      },
    ]);
    expect(upstreamTexts).toEqual([]);

    // Subsequent unsolicited short reply (no pending tool call) still fires [AGENT_UPDATE_SHORT].
    messages.push({ id: nextId++, role: "assistant", text: "Done." });
    notifyView();

    await waitFor(
      () =>
        upstreamTexts.filter((t) => t.startsWith("[AGENT_UPDATE_SHORT]"))
          .length === 1,
      2000,
      "unsolicited Done.",
    );

    // 6. Detailed reply triggers [AGENT_UPDATE].
    const detailed =
      "I audited all six modules in src/web/voice and fixed three separate regressions. " +
      "First, durable_rows.ts projects display-only notes cleanly. " +
      "Second, session.ts uses monotonic EntryId watermarks instead of idle polling. " +
      "Third, audio.ts awaits loopback RTCPeerConnection AEC before capture.";
    messages.push({ id: nextId++, role: "assistant", text: detailed });
    notifyView();

    await waitFor(
      () => upstreamTexts.some((t) => t.startsWith("[AGENT_UPDATE] ")),
      2000,
      "detailed update",
    );

    ws.close(1000, "test complete");
    await new Promise((r) => setTimeout(r, 40));
    const logLines = (await readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string; kind?: string });
    expect(logLines.some((l) => l.event === "voice_open")).toBe(true);
    expect(logLines.some((l) => l.event === "voice_ready")).toBe(true);
    expect(logLines.some((l) => l.event === "voice_sent")).toBe(true);
    expect(
      logLines.some(
        (l) => l.event === "voice_speak" && l.kind === "tool_result_short",
      ),
    ).toBe(true);
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
    await rm(dir, { recursive: true, force: true });
  }
});

test("switching agents mid-call updates EntryId watermark, sends CONTEXT_SWITCH with 12 messages, and isolates updates", async () => {
  const upstreamSetups: Array<Record<string, unknown>> = [];
  const upstreamTexts: string[] = [];

  const mockUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) =>
      server.upgrade(req)
        ? undefined
        : new Response("upgrade required", { status: 426 }),
    websocket: {
      message: (ws, raw) => {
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

  const subs = new Map<string, Set<() => void>>();
  const notify = (cid: string) => subs.get(cid)?.forEach((fn) => fn());
  const recentLimits: Array<{ cid: string; limit: number }> = [];
  const agents: Record<
    string,
    { title: string; msgs: VoiceMessageSnippet[]; nextId: number }
  > = {
    "agent-1": {
      title: "Alpha",
      nextId: 21,
      msgs: Array.from({ length: 20 }, (_, i) => ({
        id: i + 1,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `alpha-${i + 1}`,
      })),
    },
    "agent-2": {
      title: "Beta",
      nextId: 13,
      msgs: Array.from({ length: 12 }, (_, i) => ({
        id: i + 1,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `beta-${i + 1}`,
      })),
    },
  };

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
    listAgents: () =>
      Object.entries(agents).map(([id, a]) => ({
        id,
        title: a.title,
        status: "idle",
        queued: 0,
        replied_at: 1000,
        cwd: `/repo/${id}`,
      })),
    getAgent: async (cid) => {
      const a = agents[cid];
      return a
        ? {
            id: cid,
            title: a.title,
            status: "idle",
            queued: 0,
            replied_at: 1000,
            cwd: `/repo/${cid}`,
          }
        : null;
    },
    subscribe: (cid, listener) => {
      let set = subs.get(cid);
      if (!set) {
        set = new Set();
        subs.set(cid, set);
      }
      set.add(listener);
      return () => set?.delete(listener);
    },
    recentMessages: async (cid, limit) => {
      recentLimits.push({ cid, limit });
      return (agents[cid]?.msgs ?? []).slice(-limit);
    },
    deliver: async () => "ok",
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
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&thinking=minimal`,
    );
    ws.onmessage = (ev) =>
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);

    await waitFor(
      () => received.some((m) => m.type === "state" && m.state === "ready"),
      2000,
      "ready",
    );

    // thinking=minimal -> MINIMAL and standard (non-NON_BLOCKING) tools, 40 connect messages.
    expect(recentLimits[0]).toEqual({ cid: "agent-1", limit: 40 });
    const setupMin = upstreamSetups[0] as {
      generationConfig?: { thinkingConfig?: { thinkingLevel?: string } };
      tools?: Array<{ functionDeclarations?: Array<{ behavior?: string }> }>;
    };
    expect(setupMin.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: "MINIMAL",
    });
    expect(
      setupMin.tools?.[0]?.functionDeclarations?.every(
        (d) => d.behavior === undefined,
      ),
    ).toBe(true);

    // Switch to agent-2 -> fetches 20 messages & sends [CONTEXT_SWITCH].
    ws.send(JSON.stringify({ type: "switch", cid: "agent-2" }));
    await waitFor(
      () => received.some((m) => m.type === "switched" && m.cid === "agent-2"),
      2000,
      "switched",
    );
    await waitFor(
      () => upstreamTexts.some((t) => t.includes("[CONTEXT_SWITCH]")),
      2000,
      "CONTEXT_SWITCH",
    );
    expect(
      recentLimits.some((r) => r.cid === "agent-2" && r.limit === 20),
    ).toBe(true);

    // Reply on old agent-1 must be ignored; reply on agent-2 must fire.
    agents["agent-1"]!.msgs.push({
      id: agents["agent-1"]!.nextId++,
      role: "assistant",
      text: "Stale alpha reply.",
    });
    notify("agent-1");

    agents["agent-2"]!.msgs.push({
      id: agents["agent-2"]!.nextId++,
      role: "assistant",
      text: "Fresh beta reply.",
    });
    notify("agent-2");

    await waitFor(
      () => upstreamTexts.some((t) => t.includes("Fresh beta reply.")),
      2000,
      "beta update",
    );
    expect(upstreamTexts.some((t) => t.includes("Stale alpha reply."))).toBe(
      false,
    );
    ws.close(1000, "done");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("minimal blocking immediate toolResponse, switch resolving pending tool calls, and interrupted awaiting persistence", async () => {
  const upstreamSockets: Array<{ send(data: string): void }> = [];
  const upstreamToolResponses: Array<
    Array<{ id?: string; name?: string; response?: Record<string, unknown> }>
  > = [];
  const upstreamTexts: string[] = [];

  const mockUpstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req, server) =>
      server.upgrade(req)
        ? undefined
        : new Response("upgrade required", { status: 426 }),
    websocket: {
      open: (ws) => {
        upstreamSockets.push(ws);
      },
      message: (ws, raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.setup) ws.send(JSON.stringify({ setupComplete: {} }));
        const tr = msg.toolResponse as
          | {
              functionResponses?: Array<{
                id?: string;
                name?: string;
                response?: Record<string, unknown>;
              }>;
            }
          | undefined;
        if (Array.isArray(tr?.functionResponses)) {
          upstreamToolResponses.push(tr.functionResponses);
        }
        const text = (msg.realtimeInput as { text?: string } | undefined)?.text;
        if (typeof text === "string") upstreamTexts.push(text);
      },
    },
  });

  let gatePersist = false;
  const persistWaiters: Array<() => void> = [];
  let persistCalls = 0;
  const persisted: Array<{ role: string; text: string }> = [];

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    apiKey: async () => "test-gemini-key",
    upstreamUrl: `ws://127.0.0.1:${mockUpstream.port}/live`,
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
        replied_at: 1000,
        cwd: "/repo/b",
      },
    ],
    getAgent: async (cid) => ({
      id: cid,
      title: cid === "agent-1" ? "Alpha" : "Beta",
      status: "idle",
      queued: 0,
      replied_at: 1000,
      cwd: `/repo/${cid}`,
    }),
    recentMessages: async () => [],
    deliver: async () => "ok",
    recordVoiceTurn: async (_cid, role, text) => {
      persistCalls++;
      if (gatePersist) {
        await new Promise<void>((resolve) => {
          persistWaiters.push(resolve);
        });
      }
      persisted.push({ role, text });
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
    // 1. thinking=minimal sends immediate { ok: true, queued: true } toolResponse.
    const minReceived: Array<Record<string, unknown>> = [];
    const wsMin = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&thinking=minimal`,
    );
    wsMin.onmessage = (ev) =>
      minReceived.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    await waitFor(
      () => minReceived.some((m) => m.type === "state" && m.state === "ready"),
      2000,
      "minimal ready",
    );
    upstreamSockets[0]!.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "min-1",
              name: "send_to_agent",
              args: { message: "Check status" },
            },
          ],
        },
      }),
    );
    await waitFor(
      () => upstreamToolResponses.length === 1,
      2000,
      "minimal immediate toolResponse",
    );
    expect(upstreamToolResponses[0]).toEqual([
      {
        id: "min-1",
        name: "send_to_agent",
        response: {
          ok: true,
          agent_id: "agent-1",
          agent_title: "Alpha",
          sent: true,
          subscribed: true,
          queued: true,
        },
      },
    ]);
    wsMin.close(1000, "done");

    // 2. thinking=low: pending send_to_agent resolves on switch, and interrupted awaits persistLiveTurn.
    const lowReceived: Array<Record<string, unknown>> = [];
    const wsLow = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&thinking=low`,
    );
    wsLow.onmessage = (ev) =>
      lowReceived.push(JSON.parse(String(ev.data)) as Record<string, unknown>);
    await waitFor(
      () => lowReceived.some((m) => m.type === "state" && m.state === "ready"),
      2000,
      "low ready",
    );
    const lowUpstream = upstreamSockets[1]!;

    // Test interrupted awaits persistLiveTurn before emitting interrupted to client.
    gatePersist = true;
    lowUpstream.send(
      JSON.stringify({
        serverContent: {
          inputTranscription: { text: "Stop that." },
          outputTranscription: { text: "Partial reply." },
        },
      }),
    );
    await waitFor(
      () => lowReceived.some((m) => m.type === "transcript"),
      2000,
      "transcript forwarded",
    );
    lowUpstream.send(JSON.stringify({ serverContent: { interrupted: true } }));
    await waitFor(() => persistCalls > 0, 2000, "persist started");
    await new Promise((r) => setTimeout(r, 30));
    expect(lowReceived.some((m) => m.type === "interrupted")).toBe(false);
    gatePersist = false;
    for (const resolve of persistWaiters.splice(0)) resolve();
    await waitFor(
      () => lowReceived.some((m) => m.type === "interrupted"),
      2000,
      "interrupted after persist",
    );
    expect(persisted.some((p) => p.text === "Partial reply.")).toBe(true);

    // Pending send_to_agent on agent-1 resolves cleanly when switching to agent-2.
    lowUpstream.send(
      JSON.stringify({
        toolCall: {
          functionCalls: [
            {
              id: "sw-1",
              name: "send_to_agent",
              args: { message: "Long build" },
            },
          ],
        },
      }),
    );
    await waitFor(
      () => lowReceived.some((m) => m.type === "sent"),
      2000,
      "sent on low",
    );
    expect(upstreamToolResponses.length).toBe(1);

    wsLow.send(JSON.stringify({ type: "switch", cid: "agent-2" }));
    await waitFor(
      () => upstreamToolResponses.length === 2,
      2000,
      "switch resolved pending tool call",
    );
    expect(upstreamToolResponses[1]).toEqual([
      {
        id: "sw-1",
        name: "send_to_agent",
        response: {
          ok: true,
          switched: true,
          note: "Operator switched workspaces while background work continues.",
        },
      },
    ]);
    await waitFor(
      () => upstreamTexts.some((t) => t.includes("[CONTEXT_SWITCH]")),
      2000,
      "context switch note",
    );
    wsLow.close(1000, "done");
  } finally {
    await voice.close();
    await srv.close();
    mockUpstream.stop(true);
  }
});

test("custom VoiceProvider plugs into /api/voice/status and /api/voice/ws without Gemini", async () => {
  let receivedConnect: VoiceConnectOptions | null = null;
  let connectionClosed = false;

  const customProvider: VoiceProvider = {
    capabilities: {
      id: "custom-voice",
      label: "Custom Voice",
      model: "custom-voice-v1",
      voices: ["Nova", "Orion"],
      defaultVoice: "Nova",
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
          onEvent({ type: "transcript", role: "assistant", text: "Hi there." });
          onEvent({
            type: "audio",
            data: Buffer.from([1, 2, 3, 4]).toString("base64"),
            sampleRate: 16000,
          });
          onEvent({ type: "turnComplete", idle: true });
        },
        sendText() {},
        sendToolResponses() {},
        close() {
          connectionClosed = true;
        },
      };
    },
  };

  const router = new Router();
  const voice = registerVoiceRoutes(router, {
    providers: [customProvider],
    listAgents: () => [],
    getAgent: async () => null,
    recentMessages: async () => [],
    deliver: async () => "ok",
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
    const statusRes = await fetch(
      `http://127.0.0.1:${srv.port}/api/voice/status`,
    );
    const status = (await statusRes.json()) as Record<string, unknown>;
    expect(status.available).toBe(true);
    expect(status.provider).toBe("custom-voice");
    expect(status.model).toBe("custom-voice-v1");
    expect(status.voices).toEqual(["Nova", "Orion"]);

    const received: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(
      `ws://127.0.0.1:${srv.port}/api/voice/ws?cid=agent-1&voice=Orion`,
    );
    ws.onmessage = (ev) =>
      received.push(JSON.parse(String(ev.data)) as Record<string, unknown>);

    await waitFor(
      () => received.some((m) => m.type === "state" && m.state === "ready"),
      2000,
      "ready",
    );
    expect(receivedConnect).not.toBeNull();
    expect(receivedConnect!.voice).toBe("Orion");

    ws.send(new Int16Array([10, 20, 30, 40]).buffer);
    await waitFor(
      () => received.some((m) => m.type === "audio" && m.sampleRate === 16000),
      2000,
      "audio",
    );

    ws.close(1000, "done");
    await waitFor(() => connectionClosed, 2000, "close");
  } finally {
    await voice.close();
    await srv.close();
  }
});

test("display-only and legacy recurse.note entries project chronologically while display-only stays out of LLM model context", async () => {
  // 1. Projection check for both display-only (new) and model-bearing (legacy) recurse.note rows.
  const displayUser = {
    id: 10 as never,
    conversationId: 1 as never,
    kind: "recurse.note",
    data: {
      displayMessage: {
        role: "user" as const,
        content: stampMessage(
          { content: "Summarize the diff.", origin: "operator" },
          "agent-1",
        ),
        timestamp: 1700000000000,
      },
    },
  };
  const displayAssistant = {
    id: 11 as never,
    conversationId: 1 as never,
    kind: "recurse.note",
    data: {
      displayMessage: {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Two files changed." }],
        provider: "voice",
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
    },
  };
  const legacyAssistant = {
    id: 12 as never,
    conversationId: 1 as never,
    kind: "recurse.note",
    model: [
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "Legacy voice note." }],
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
        timestamp: 1700000002000,
      },
    ],
  };

  const projected = projectionEntries(
    [displayUser, displayAssistant, legacyAssistant],
    rowState(),
  );
  expect(projected).toHaveLength(3);
  expect(projected.map((p) => p.kind)).toEqual([
    "recurse.note",
    "recurse.note",
    "recurse.note",
  ]);
  const uRows = entryRows(projected[0]!.id, projected[0]!).rows;
  const aRows = entryRows(projected[1]!.id, projected[1]!).rows;
  const lRows = entryRows(projected[2]!.id, projected[2]!).rows;
  expect(uRows[0]!.role).toBe("user");
  expect(uRows[0]!.origin).toBe("operator");
  expect(uRows[0]!.text).toContain("Summarize the diff.");
  expect(aRows[0]!.role).toBe("assistant");
  expect(aRows[0]!.text).toBe("Two files changed.");
  expect((aRows[0]!.model_response as Record<string, unknown>).provider).toBe(
    "voice",
  );
  expect(lRows[0]!.text).toBe("Legacy voice note.");

  // 2. Real DurableHost writeNote check: stored with model === undefined (zero LLM context leak)
  // and readable via durable.transcript().
  const world = await switchoverWorld();
  try {
    const cid = "voice-note-durable";
    await world.instance.conversations.save({
      id: cid,
      backend: "durable",
      model: "recurse-test/scripted",
      effort: "off",
      workdir: world.root,
      status: "idle",
    });
    const host = world.instance.durable;
    expect(
      await host.writeNote(cid, "user", "Check build status", "voice:u:1"),
    ).toBe(true);
    expect(
      await host.writeNote(
        cid,
        "assistant",
        "Checking the build now.",
        "voice:a:1",
        { provider: "voice", model: "gemini-4-live" },
      ),
    ).toBe(true);

    const opened = await host.open(cid);
    const { items } = await opened.conversation.entries(
      {},
      20,
      undefined,
      context,
    );
    const notes = items.filter((e) => e.kind === "recurse.note");
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      expect(note.model).toBeUndefined();
    }

    const page = await host.transcript(cid, { limit: 10 });
    const rows = page.rows as Array<[number, { kind?: string }]>;
    expect(rows).toHaveLength(2);
    expect(rows[0]![1].kind).toBe("recurse.note");
    expect(rows[1]![1].kind).toBe("recurse.note");
    expect(rows[0]![0]).toBeLessThan(rows[1]![0]);
  } finally {
    await world.close();
  }
});
