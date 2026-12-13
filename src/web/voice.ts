// Operator-only same-origin Gemini Live voice comms proxy (/api/voice/ws).
// Keeps the stored Gemini API key strictly on the server, streams 16 kHz PCM
// audio up and 24 kHz PCM audio + transcripts down, and bridges live tool
// calls (send_to_agent, list_agents, read_agent_reply) into Recurse.
import type { ServerWebSocket } from "bun";
import { agentMarked, isOperator } from "./request_auth";
import { HttpError, jsonResponse, type Router } from "./router";

const GEMINI_LIVE_MODEL = "models/gemini-4-live";
const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const DEFAULT_VOICE_NAME = "Aoede";
const WATCH_INTERVAL_MS = 900;
const DEDUPE_WINDOW_MS = 10_000;
const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
const MAX_SNIPPET_CHARS = 1600;

export interface VoiceSocketData {
  readonly kind: "voice";
  cid: string;
}

export interface VoiceAgentSummary {
  id: string;
  title: string;
  status: string;
  queued: number;
  replied_at: number | null;
  cwd: string | null;
}

export interface VoiceMessageSnippet {
  role: string;
  text: string;
}

interface VoiceRoutesDeps {
  apiKey(): Promise<string | null>;
  listAgents(): VoiceAgentSummary[];
  getAgent(cid: string): Promise<VoiceAgentSummary | null>;
  recentMessages(cid: string, limit: number): Promise<VoiceMessageSnippet[]>;
  deliver(cid: string, content: string): Promise<string | null>;
  signal?: AbortSignal;
}

interface VoiceSession {
  ws: ServerWebSocket<VoiceSocketData>;
  upstream: WebSocket | null;
  cid: string;
  ready: boolean;
  closed: boolean;
  speakingAllowed: boolean;
  deliveredThisTurn: boolean;
  pendingUserTranscript: string;
  lastSentKey: string;
  lastSentAt: number;
  lastRepliedAt: number | null;
  lastAssistantText: string;
  watchTimer: ReturnType<typeof setInterval> | null;
  pendingAudio: string[];
}

function sameOriginAllowed(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    const reqUrl = new URL(request.url);
    const origUrl = new URL(origin);
    const host = request.headers.get("host") || reqUrl.host;
    return origUrl.host === host;
  } catch {
    return false;
  }
}

function trimSnippet(text: string, max = MAX_SNIPPET_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function buildSystemInstruction(
  agent: VoiceAgentSummary | null,
  recent: VoiceMessageSnippet[],
  allAgents: VoiceAgentSummary[],
): string {
  const name = agent?.title || agent?.id || "the active agent";
  const lines = [
    `You are a silent voice-to-text-to-voice relay for the Recurse coding agent "${name}".`,
    "You are NEVER an independent chatbot. NEVER answer the operator yourself, NEVER make small talk, and NEVER speak acknowledgments like 'got it' or 'on it'.",
    "When the operator speaks, call send_to_agent ONCE with their exact words and emit NO speech afterward.",
    "ONLY speak when you receive a message starting with [Reply from active agent]. When that arrives, speak ONLY the agent's reply directly to the operator in FIRST PERSON, naturally and concisely (summarizing any code, hashes, or long file paths into plain spoken English).",
  ];
  if (agent) {
    lines.push(
      `\nActive agent: "${name}" (id: ${agent.id}, status: ${agent.status}${agent.cwd ? `, cwd: ${agent.cwd}` : ""}).`,
    );
  }
  if (recent.length) {
    lines.push("\nRecent context:");
    for (const m of recent.slice(-4)) {
      const snippet = trimSnippet(m.text, 240);
      if (snippet) lines.push(`- ${m.role}: ${snippet}`);
    }
  }
  const active = allAgents
    .filter((a) => a.status === "running" || a.status === "waiting")
    .slice(0, 6);
  if (active.length) {
    lines.push(
      `\nBusy agents: ${active.map((a) => `${a.title || a.id} (${a.status})`).join(", ")}.`,
    );
  }
  return lines.join("\n");
}

const TOOL_DECLARATIONS = [
  {
    name: "send_to_agent",
    description:
      "Send a message or task to the active Recurse coding agent (or another agent by id or title). Returns immediately while the agent works asynchronously.",
    parameters: {
      type: "OBJECT",
      properties: {
        message: {
          type: "STRING",
          description: "The instruction or question to send to the agent.",
        },
        agent_id: {
          type: "STRING",
          description:
            "Optional agent id or title substring. Omit to target the currently open conversation.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "list_agents",
    description:
      "List recent and currently running Recurse agents with their status.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
  {
    name: "read_agent_reply",
    description:
      "Read the latest messages and current status of the active agent (or another agent by id or title).",
    parameters: {
      type: "OBJECT",
      properties: {
        agent_id: {
          type: "STRING",
          description:
            "Optional agent id or title substring. Omit to read the active conversation.",
        },
      },
    },
  },
];

export function registerVoiceRoutes(router: Router, deps: VoiceRoutesDeps) {
  const sessions = new Map<ServerWebSocket<VoiceSocketData>, VoiceSession>();

  const sendClient = (ws: ServerWebSocket<VoiceSocketData>, msg: unknown) => {
    try {
      ws.send(JSON.stringify(msg));
    } catch {}
  };

  const resolveTargetId = (requested: unknown, fallbackCid: string): string => {
    const query = typeof requested === "string" ? requested.trim() : "";
    if (!query) return fallbackCid;
    const all = deps.listAgents();
    const exact = all.find((a) => a.id === query);
    if (exact) return exact.id;
    const lower = query.toLowerCase();
    const byTitle = all.find((a) => a.title.toLowerCase().includes(lower));
    return byTitle ? byTitle.id : query;
  };

  const closeSession = (
    session: VoiceSession,
    reason = "session closed",
  ): void => {
    if (session.closed) return;
    session.closed = true;
    session.ready = false;
    session.pendingAudio.length = 0;
    if (session.watchTimer) {
      clearInterval(session.watchTimer);
      session.watchTimer = null;
    }
    if (session.upstream) {
      try {
        if (
          session.upstream.readyState === WebSocket.OPEN ||
          session.upstream.readyState === WebSocket.CONNECTING
        ) {
          session.upstream.close(1000, reason);
        }
      } catch {}
      session.upstream = null;
    }
  };

  const sendUpstream = (session: VoiceSession, payload: unknown): boolean => {
    const up = session.upstream;
    if (!up || up.readyState !== WebSocket.OPEN) return false;
    try {
      up.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  const deliverDeduped = async (
    session: VoiceSession,
    target: string,
    rawMessage: string,
  ): Promise<{ ok: boolean; deduplicated?: boolean; agent: string }> => {
    const message = rawMessage.trim();
    const norm = `${target}\n${message.toLowerCase().replace(/\s+/g, " ")}`;
    const now = Date.now();
    const info = await deps.getAgent(target).catch(() => null);
    const agent = info?.title || target;
    if (
      session.lastSentKey === norm &&
      now - session.lastSentAt < DEDUPE_WINDOW_MS
    ) {
      return { ok: true, deduplicated: true, agent };
    }
    session.lastSentKey = norm;
    session.lastSentAt = now;
    session.deliveredThisTurn = true;
    session.pendingUserTranscript = "";
    await deps.deliver(target, message);
    sendClient(session.ws, {
      type: "sent",
      agent,
      message: trimSnippet(message, 140),
    });
    return { ok: true, agent };
  };

  const handleToolCall = async (
    session: VoiceSession,
    calls: Array<{
      id?: string;
      name?: string;
      args?: Record<string, unknown>;
    }>,
  ) => {
    const responses: Array<{
      id?: string;
      name: string;
      response: Record<string, unknown>;
    }> = [];
    for (const call of calls) {
      const name = String(call.name ?? "");
      const args = call.args ?? {};
      sendClient(session.ws, { type: "state", state: "tool", detail: name });
      try {
        if (name === "send_to_agent") {
          const message =
            typeof args.message === "string" ? args.message.trim() : "";
          const target = resolveTargetId(args.agent_id, session.cid);
          if (!target) {
            responses.push({
              id: call.id,
              name,
              response: { error: "No active agent selected." },
            });
          } else if (!message) {
            responses.push({
              id: call.id,
              name,
              response: { error: "Message is empty." },
            });
          } else {
            const sent = await deliverDeduped(session, target, message);
            responses.push({
              id: call.id,
              name,
              response: {
                ...sent,
                instruction:
                  "Delivered. Do NOT speak now; stay silent until [Reply from active agent] arrives.",
              },
            });
          }
        } else if (name === "list_agents") {
          const all = deps.listAgents().slice(0, 20);
          responses.push({
            id: call.id,
            name,
            response: {
              active_id: session.cid || null,
              agents: all.map((a) => ({
                id: a.id,
                title: a.title || a.id,
                status: a.status,
                queued: a.queued,
              })),
            },
          });
        } else if (name === "read_agent_reply") {
          const target = resolveTargetId(args.agent_id, session.cid);
          if (!target) {
            responses.push({
              id: call.id,
              name,
              response: { error: "No active agent selected." },
            });
          } else {
            const [info, msgs] = await Promise.all([
              deps.getAgent(target),
              deps.recentMessages(target, 6),
            ]);
            responses.push({
              id: call.id,
              name,
              response: {
                agent: info?.title || target,
                status: info?.status ?? "unknown",
                messages: msgs.slice(-4).map((m) => ({
                  role: m.role,
                  text: trimSnippet(m.text, 600),
                })),
              },
            });
          }
        } else {
          responses.push({
            id: call.id,
            name,
            response: { error: `Unknown tool: ${name}` },
          });
        }
      } catch (error) {
        responses.push({
          id: call.id,
          name,
          response: {
            error: error instanceof Error ? error.message : "tool failed",
          },
        });
      }
    }
    if (!session.closed) {
      sendUpstream(session, {
        toolResponse: { functionResponses: responses },
      });
      sendClient(session.ws, { type: "state", state: "ready" });
    }
  };

  const connectUpstream = async (session: VoiceSession) => {
    const key = await deps.apiKey();
    if (!key) {
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail: "Gemini API key not configured in Settings → Providers.",
      });
      try {
        session.ws.close(1011, "missing gemini key");
      } catch {}
      return;
    }
    const [agent, recent] = session.cid
      ? await Promise.all([
          deps.getAgent(session.cid).catch(() => null),
          deps.recentMessages(session.cid, 6).catch(() => []),
        ])
      : [null, []];
    if (session.closed) return;
    session.lastRepliedAt = agent?.replied_at ?? null;
    const latestAssistant = [...recent]
      .reverse()
      .find((m) => m.role === "assistant");
    session.lastAssistantText = latestAssistant?.text ?? "";
    const systemInstruction = buildSystemInstruction(
      agent,
      recent,
      deps.listAgents(),
    );

    const upstream = new WebSocket(
      `${GEMINI_LIVE_WS_BASE}?key=${encodeURIComponent(key)}`,
    );
    session.upstream = upstream;

    upstream.addEventListener("open", () => {
      if (session.closed) {
        upstream.close(1000, "client closed");
        return;
      }
      sendUpstream(session, {
        setup: {
          model: GEMINI_LIVE_MODEL,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: DEFAULT_VOICE_NAME },
              },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
        },
      });
    });

    upstream.addEventListener("message", async (event) => {
      if (session.closed) return;
      let raw: string;
      if (typeof event.data === "string") raw = event.data;
      else if (event.data instanceof ArrayBuffer)
        raw = new TextDecoder().decode(event.data);
      else if (event.data instanceof Blob) raw = await event.data.text();
      else raw = String(event.data);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.setupComplete) {
        session.ready = true;
        sendClient(session.ws, {
          type: "state",
          state: "ready",
          agentTitle: agent?.title || session.cid || null,
        });
        for (const chunk of session.pendingAudio.splice(0)) {
          sendUpstream(session, {
            realtimeInput: {
              audio: { data: chunk, mimeType: "audio/pcm;rate=16000" },
            },
          });
        }
        return;
      }

      if (msg.goAway) {
        sendClient(session.ws, {
          type: "state",
          state: "error",
          detail:
            "Live voice session time limit reached — tap mic to reconnect.",
        });
        closeSession(session, "goAway");
        try {
          session.ws.close(1000, "goAway");
        } catch {}
        return;
      }

      const toolCall = msg.toolCall as
        | {
            functionCalls?: Array<{
              id?: string;
              name?: string;
              args?: Record<string, unknown>;
            }>;
          }
        | undefined;
      if (toolCall?.functionCalls?.length) {
        void handleToolCall(session, toolCall.functionCalls);
        return;
      }

      const sc = msg.serverContent as
        | {
            interrupted?: boolean;
            turnComplete?: boolean;
            inputTranscription?: { text?: string };
            outputTranscription?: { text?: string };
            modelTurn?: {
              parts?: Array<{
                inlineData?: { mimeType?: string; data?: string };
              }>;
            };
          }
        | undefined;
      if (!sc) return;

      if (sc.interrupted) {
        session.speakingAllowed = false;
        sendClient(session.ws, { type: "interrupted" });
      }
      if (sc.inputTranscription?.text) {
        session.speakingAllowed = false;
        session.pendingUserTranscript += sc.inputTranscription.text;
        sendClient(session.ws, {
          type: "transcript",
          role: "user",
          text: sc.inputTranscription.text,
        });
      }
      // Strictly gate output audio/transcript so only real active-agent replies speak.
      if (session.speakingAllowed) {
        if (sc.outputTranscription?.text) {
          sendClient(session.ws, {
            type: "transcript",
            role: "assistant",
            text: sc.outputTranscription.text,
          });
        }
        if (sc.modelTurn?.parts) {
          for (const part of sc.modelTurn.parts) {
            const data = part.inlineData?.data;
            if (data) {
              sendClient(session.ws, {
                type: "audio",
                data,
                mimeType: part.inlineData?.mimeType || "audio/pcm;rate=24000",
              });
            }
          }
        }
      }
      if (sc.turnComplete) {
        if (session.speakingAllowed) {
          session.speakingAllowed = false;
          sendClient(session.ws, { type: "turnComplete" });
        } else {
          // If Gemini didn't call send_to_agent for the operator's spoken turn,
          // forward the captured input transcript directly so nothing is ever dropped.
          const leftover = session.pendingUserTranscript.trim();
          const alreadyDelivered = session.deliveredThisTurn;
          session.pendingUserTranscript = "";
          session.deliveredThisTurn = false;
          if (!alreadyDelivered && leftover.length >= 2 && session.cid) {
            void deliverDeduped(session, session.cid, leftover).catch(() => {});
          }
          sendClient(session.ws, { type: "state", state: "ready" });
        }
      }
    });

    upstream.addEventListener("error", () => {
      if (session.closed) return;
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail: "Gemini Live connection error.",
      });
    });

    upstream.addEventListener("close", (ev) => {
      if (session.closed) return;
      const reason = ev.reason || `code ${ev.code}`;
      if (ev.code !== 1000) {
        sendClient(session.ws, {
          type: "state",
          state: "error",
          detail: `Voice disconnected (${reason}).`,
        });
      }
      closeSession(session, "upstream closed");
      try {
        session.ws.close(1000, "upstream closed");
      } catch {}
    });

    // Proactively relay the active agent's replies back into the live voice call.
    session.watchTimer = setInterval(async () => {
      if (session.closed || !session.ready || !session.cid) return;
      try {
        const current = await deps.getAgent(session.cid);
        if (!current || current.status === "running") return;
        const repliedChanged =
          current.replied_at !== null &&
          current.replied_at !== session.lastRepliedAt;
        const msgs = await deps.recentMessages(session.cid, 3);
        const last = [...msgs].reverse().find((m) => m.role === "assistant");
        const nextText = last?.text ?? "";
        const textChanged =
          !!nextText && nextText !== session.lastAssistantText;
        if (repliedChanged || textChanged) {
          session.lastRepliedAt = current.replied_at;
          if (nextText) session.lastAssistantText = nextText;
          if (nextText) {
            session.speakingAllowed = true;
            session.pendingUserTranscript = "";
            session.deliveredThisTurn = false;
            sendUpstream(session, {
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: `[Reply from active agent "${current.title || session.cid}"]:\n${trimSnippet(nextText, 1400)}\n\nSpeak this reply directly to the operator in first person, concise and conversational.`,
                      },
                    ],
                  },
                ],
                turnComplete: true,
              },
            });
          }
        }
      } catch {}
    }, WATCH_INTERVAL_MS);
  };

  router.get("/api/voice/status", async (ex) => {
    if (!isOperator(ex) || agentMarked(ex))
      throw new HttpError(403, "operator authentication required");
    const key = await deps.apiKey();
    return jsonResponse({ available: !!key, model: "gemini-4-live" });
  });

  router.get("/api/voice/ws", async (ex) => {
    if (!isOperator(ex) || agentMarked(ex))
      throw new HttpError(403, "operator authentication required");
    if (!sameOriginAllowed(ex.request))
      throw new HttpError(403, "cross-origin WebSocket rejected");
    if (!ex.upgrade) throw new HttpError(426, "WebSocket upgrade unavailable");
    const cid = ex.url.searchParams.get("cid") ?? "";
    const data: VoiceSocketData = { kind: "voice", cid };
    if (!ex.upgrade(data))
      throw new HttpError(426, "WebSocket upgrade required");
    return new Response(null, { status: 101 });
  });

  const websocket = {
    open(ws: ServerWebSocket<VoiceSocketData>) {
      const session: VoiceSession = {
        ws,
        upstream: null,
        cid: ws.data.cid,
        ready: false,
        closed: false,
        speakingAllowed: false,
        deliveredThisTurn: false,
        pendingUserTranscript: "",
        lastSentKey: "",
        lastSentAt: 0,
        lastRepliedAt: null,
        lastAssistantText: "",
        watchTimer: null,
        pendingAudio: [],
      };
      sessions.set(ws, session);
      sendClient(ws, { type: "state", state: "connecting" });
      void connectUpstream(session);
    },
    message(ws: ServerWebSocket<VoiceSocketData>, raw: string | Buffer) {
      const session = sessions.get(ws);
      if (!session || session.closed) return;
      if (typeof raw !== "string") {
        // Binary Int16 16 kHz PCM frame straight from browser AudioWorklet
        if (raw.byteLength === 0 || raw.byteLength > MAX_AUDIO_FRAME_BYTES)
          return;
        const b64 = Buffer.from(raw).toString("base64");
        if (!session.ready) {
          if (session.pendingAudio.length < 16) session.pendingAudio.push(b64);
          return;
        }
        sendUpstream(session, {
          realtimeInput: {
            audio: { data: b64, mimeType: "audio/pcm;rate=16000" },
          },
        });
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "audio" && typeof msg.data === "string") {
        if (!session.ready) {
          if (session.pendingAudio.length < 16)
            session.pendingAudio.push(msg.data);
          return;
        }
        sendUpstream(session, {
          realtimeInput: {
            audio: { data: msg.data, mimeType: "audio/pcm;rate=16000" },
          },
        });
      } else if (msg.type === "text" && typeof msg.text === "string") {
        if (!session.ready) return;
        sendUpstream(session, {
          realtimeInput: { text: msg.text },
        });
      } else if (msg.type === "switch" && typeof msg.cid === "string") {
        session.cid = msg.cid;
        void Promise.all([
          deps.getAgent(msg.cid).catch(() => null),
          deps.recentMessages(msg.cid, 2).catch(() => []),
        ]).then(([info, msgs]) => {
          if (session.closed) return;
          session.lastRepliedAt = info?.replied_at ?? null;
          const last = [...msgs].reverse().find((m) => m.role === "assistant");
          session.lastAssistantText = last?.text ?? "";
          if (session.ready && info) {
            sendUpstream(session, {
              clientContent: {
                turns: [
                  {
                    role: "user",
                    parts: [
                      {
                        text: `[Context update: Operator switched to agent "${info.title || info.id}" (id: ${info.id}, status: ${info.status}). Forward all subsequent messages to this agent. Do not speak unless addressed.]`,
                      },
                    ],
                  },
                ],
                turnComplete: false,
              },
            });
          }
        });
      }
    },
    close(ws: ServerWebSocket<VoiceSocketData>) {
      const session = sessions.get(ws);
      if (session) {
        closeSession(session, "client disconnected");
        sessions.delete(ws);
      }
    },
  };

  const close = async () => {
    for (const [ws, session] of sessions) {
      closeSession(session, "server shutdown");
      try {
        ws.close(1001, "server shutdown");
      } catch {}
    }
    sessions.clear();
  };

  deps.signal?.addEventListener("abort", () => void close(), { once: true });
  return { websocket, close };
}
