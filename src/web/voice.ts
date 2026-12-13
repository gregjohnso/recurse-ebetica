// Operator-only same-origin Gemini Live voice relay (/api/voice/ws).
// Keeps the stored Gemini API key strictly on the server, streams 16 kHz PCM
// audio up, forwards operator speech transcripts straight to the active agent
// with zero chatbot tool-turn latency, and speaks only the active agent's
// completed replies back over 24 kHz PCM with instant barge-in.
import type { ServerWebSocket } from "bun";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { agentMarked, isOperator } from "./request_auth";
import { HttpError, jsonResponse, type Router } from "./router";

const GEMINI_LIVE_MODEL = "models/gemini-4-live";
const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const DEFAULT_VOICE_NAME = "Aoede";
export const GEMINI_VOICES = [
  "Aoede",
  "Puck",
  "Kore",
  "Charon",
  "Fenrir",
  "Leda",
  "Orus",
  "Zephyr",
] as const;
const ALLOWED_VOICES: ReadonlySet<string> = new Set(GEMINI_VOICES);
const WATCH_INTERVAL_MS = 800;
const TRANSCRIPT_FLUSH_MS = 1500;
const PROGRESS_SPEAK_MS = 6000;
const DEDUPE_WINDOW_MS = 10_000;
const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
const MAX_SNIPPET_CHARS = 1600;
const VOICE_MESSAGE_PREFIX = "[voice] ";

export interface VoiceSocketData {
  readonly kind: "voice";
  cid: string;
  voice: string;
}

export interface VoiceAgentSummary {
  id: string;
  title: string;
  status: string;
  queued: number;
  replied_at: number | null;
  cwd: string | null;
  activity?: string | null;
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
  log?(event: string, fields?: Record<string, unknown>): void;
  logFile?: string;
  signal?: AbortSignal;
  upstreamUrl?: string;
  watchIntervalMs?: number;
  transcriptFlushMs?: number;
}

interface VoiceSession {
  ws: ServerWebSocket<VoiceSocketData>;
  upstream: WebSocket | null;
  cid: string;
  voice: string;
  ready: boolean;
  closed: boolean;
  speakingAllowed: boolean;
  pendingUserTranscript: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  lastSentKey: string;
  lastSentAt: number;
  lastSpokenText: string;
  lastSpokenAt: number;
  lastRepliedAt: number | null;
  lastAssistantText: string;
  runningSince: number | null;
  progressSpoken: boolean;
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

function isSelfEcho(
  candidate: string,
  spoken: string,
  elapsedMs: number,
): boolean {
  if (!spoken || elapsedMs > 12_000) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const c = norm(candidate);
  const sp = norm(spoken);
  if (!c || !sp) return false;
  if (sp.includes(c)) return true;
  const cWords = c.split(" ").filter((w) => w.length > 2);
  if (!cWords.length) return false;
  const spSet = new Set(sp.split(" "));
  const hits = cWords.filter((w) => spSet.has(w)).length;
  return hits / cWords.length >= 0.8;
}

function buildSystemInstruction(agent: VoiceAgentSummary | null): string {
  const name = agent?.title || agent?.id || "the active agent";
  return [
    `You are ONLY a verbatim text-to-speech voice output for the coding agent "${name}".`,
    "NEVER answer, comment on, or react to the operator's spoken audio yourself.",
    "ONLY speak when you receive a text input starting with [SPEAK].",
    "When you receive [SPEAK], read the text after [SPEAK] STRICTLY VERBATIM word-for-word in a natural voice, with zero paraphrasing, zero commentary, and zero additions; only skip raw markdown formatting characters like backticks or asterisks.",
    "For any other audio input from the operator, respond with nothing.",
  ].join("\n");
}

export function registerVoiceRoutes(router: Router, deps: VoiceRoutesDeps) {
  const sessions = new Map<ServerWebSocket<VoiceSocketData>, VoiceSession>();
  let logChain: Promise<void> | null = null;

  const recordEvent = (event: string, fields: Record<string, unknown> = {}) => {
    try {
      deps.log?.(event, fields);
    } catch {}
    if (!deps.logFile) return;
    const logFile = deps.logFile;
    const line = `${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`;
    const base =
      logChain ??
      mkdir(dirname(logFile), { recursive: true })
        .then(() => {})
        .catch(() => {});
    logChain = base
      .then(() => appendFile(logFile, line, "utf8"))
      .catch(() => {});
  };

  const sendClient = (ws: ServerWebSocket<VoiceSocketData>, msg: unknown) => {
    try {
      ws.send(JSON.stringify(msg));
    } catch {}
  };

  const clearFlushTimer = (session: VoiceSession) => {
    if (session.flushTimer) {
      clearTimeout(session.flushTimer);
      session.flushTimer = null;
    }
  };

  const closeSession = (
    session: VoiceSession,
    reason = "session closed",
  ): void => {
    if (session.closed) return;
    session.closed = true;
    session.ready = false;
    session.pendingAudio.length = 0;
    clearFlushTimer(session);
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

  const flushUserTranscript = async (session: VoiceSession) => {
    clearFlushTimer(session);
    const message = session.pendingUserTranscript.trim();
    session.pendingUserTranscript = "";
    if (!message || message.length < 2 || !session.cid || session.closed)
      return;
    // Drop acoustic self-echo matching what we just spoke aloud.
    if (
      isSelfEcho(
        message,
        session.lastSpokenText,
        Date.now() - session.lastSpokenAt,
      )
    ) {
      return;
    }
    const norm = `${session.cid}\n${message.toLowerCase().replace(/\s+/g, " ")}`;
    const now = Date.now();
    if (
      session.lastSentKey === norm &&
      now - session.lastSentAt < DEDUPE_WINDOW_MS
    ) {
      return;
    }
    session.lastSentKey = norm;
    session.lastSentAt = now;
    try {
      await deps.deliver(session.cid, `${VOICE_MESSAGE_PREFIX}${message}`);
      recordEvent("voice_sent", {
        cid: session.cid,
        chars: message.length,
      });
      const info = await deps.getAgent(session.cid).catch(() => null);
      sendClient(session.ws, {
        type: "sent",
        agent: info?.title || session.cid,
        message: trimSnippet(message, 140),
      });
    } catch {}
  };

  const connectUpstream = async (session: VoiceSession) => {
    const key = await deps.apiKey();
    if (!key) {
      recordEvent("voice_upstream_error", {
        cid: session.cid,
        detail: "missing_gemini_key",
      });
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail: "Gemini API key not configured in Settings → Providers.",
        recoverable: false,
      });
      try {
        session.ws.close(1011, "missing gemini key");
      } catch {}
      return;
    }
    const [agent, recent] = session.cid
      ? await Promise.all([
          deps.getAgent(session.cid).catch(() => null),
          deps.recentMessages(session.cid, 4).catch(() => []),
        ])
      : [null, []];
    if (session.closed) return;
    session.lastRepliedAt = agent?.replied_at ?? null;
    const latestAssistant = [...recent]
      .reverse()
      .find((m) => m.role === "assistant");
    session.lastAssistantText = latestAssistant?.text ?? "";

    const upstreamBase = deps.upstreamUrl ?? GEMINI_LIVE_WS_BASE;
    const upstream = new WebSocket(
      `${upstreamBase}?key=${encodeURIComponent(key)}`,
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
                prebuiltVoiceConfig: { voiceName: session.voice },
              },
            },
          },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: {
            parts: [{ text: buildSystemInstruction(agent) }],
          },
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
        const agentTitle = agent?.title || session.cid || null;
        recordEvent("voice_ready", {
          cid: session.cid,
          voice: session.voice,
          agentTitle,
        });
        sendClient(session.ws, {
          type: "state",
          state: "ready",
          agentTitle,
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
        recordEvent("voice_upstream_close", {
          cid: session.cid,
          code: 1000,
          reason: "goAway",
        });
        sendClient(session.ws, {
          type: "state",
          state: "error",
          detail: "Voice session limit reached — reconnecting…",
          recoverable: true,
        });
        closeSession(session, "goAway");
        try {
          session.ws.close(1012, "goAway");
        } catch {}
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
        // Flush straight to the active agent once the operator pauses speaking
        // — no waiting for Gemini to generate or execute a tool turn.
        clearFlushTimer(session);
        session.flushTimer = setTimeout(() => {
          void flushUserTranscript(session);
        }, deps.transcriptFlushMs ?? TRANSCRIPT_FLUSH_MS);
      }

      // Strictly gate output audio/transcript so only real active-agent replies speak.
      if (session.speakingAllowed) {
        if (sc.outputTranscription?.text) {
          session.lastSpokenText =
            `${session.lastSpokenText} ${sc.outputTranscription.text}`.slice(
              -1200,
            );
          session.lastSpokenAt = Date.now();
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
          void flushUserTranscript(session);
        }
      }
    });

    upstream.addEventListener("error", () => {
      if (session.closed) return;
      recordEvent("voice_upstream_error", {
        cid: session.cid,
        detail: "websocket_error",
      });
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail: "Gemini Live connection error.",
        recoverable: true,
      });
    });

    upstream.addEventListener("close", (ev) => {
      if (session.closed) return;
      const reason = ev.reason || `code ${ev.code}`;
      recordEvent("voice_upstream_close", {
        cid: session.cid,
        code: ev.code,
        reason: ev.reason || "",
      });
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail: `Voice disconnected (${reason}).`,
        recoverable: true,
      });
      closeSession(session, "upstream closed");
      try {
        session.ws.close(1012, "upstream closed");
      } catch {}
    });

    // Watch the active agent: report live working status while running and
    // speak completed replies via realtimeInput.text.
    session.watchTimer = setInterval(async () => {
      if (session.closed || !session.ready || !session.cid) return;
      try {
        const current = await deps.getAgent(session.cid);
        if (!current) return;
        if (current.status === "running") {
          const now = Date.now();
          if (session.runningSince === null) {
            session.runningSince = now;
            session.progressSpoken = false;
          }
          const elapsedSec = Math.floor((now - session.runningSince) / 1000);
          sendClient(session.ws, {
            type: "working",
            elapsedSec,
            activity: current.activity || null,
          });
          if (
            !session.progressSpoken &&
            !session.speakingAllowed &&
            now - session.runningSince >= PROGRESS_SPEAK_MS
          ) {
            session.progressSpoken = true;
            session.speakingAllowed = true;
            const detail = current.activity
              ? `I'm on it — ${current.activity}.`
              : "I'm working on that now, give me just a moment.";
            recordEvent("voice_speak", {
              cid: session.cid,
              kind: "progress",
              chars: detail.length,
            });
            sendUpstream(session, {
              realtimeInput: { text: `[SPEAK] ${detail}` },
            });
          }
          return;
        }
        session.runningSince = null;
        session.progressSpoken = false;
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
          if (nextText) {
            const spoken = trimSnippet(nextText, 1400);
            session.lastAssistantText = nextText;
            session.lastSpokenText = nextText;
            session.lastSpokenAt = Date.now();
            session.speakingAllowed = true;
            recordEvent("voice_speak", {
              cid: session.cid,
              kind: "reply",
              chars: spoken.length,
            });
            sendUpstream(session, {
              realtimeInput: {
                text: `[SPEAK] ${spoken}`,
              },
            });
          }
        }
      } catch {}
    }, deps.watchIntervalMs ?? WATCH_INTERVAL_MS);
  };

  router.get("/api/voice/status", async (ex) => {
    if (!isOperator(ex) || agentMarked(ex))
      throw new HttpError(403, "operator authentication required");
    const key = await deps.apiKey();
    return jsonResponse({
      available: !!key,
      model: "gemini-4-live",
      voices: [...GEMINI_VOICES],
    });
  });

  router.get("/api/voice/ws", async (ex) => {
    if (!isOperator(ex) || agentMarked(ex))
      throw new HttpError(403, "operator authentication required");
    if (!sameOriginAllowed(ex.request))
      throw new HttpError(403, "cross-origin WebSocket rejected");
    if (!ex.upgrade) throw new HttpError(426, "WebSocket upgrade unavailable");
    const cid = ex.url.searchParams.get("cid") ?? "";
    const requestedVoice = ex.url.searchParams.get("voice") ?? "";
    const voice = ALLOWED_VOICES.has(requestedVoice)
      ? requestedVoice
      : DEFAULT_VOICE_NAME;
    const data: VoiceSocketData = { kind: "voice", cid, voice };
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
        voice: ws.data.voice || DEFAULT_VOICE_NAME,
        ready: false,
        closed: false,
        speakingAllowed: false,
        pendingUserTranscript: "",
        flushTimer: null,
        lastSentKey: "",
        lastSentAt: 0,
        lastSpokenText: "",
        lastSpokenAt: 0,
        lastRepliedAt: null,
        lastAssistantText: "",
        runningSince: null,
        progressSpoken: false,
        watchTimer: null,
        pendingAudio: [],
      };
      sessions.set(ws, session);
      recordEvent("voice_open", { cid: session.cid, voice: session.voice });
      sendClient(ws, { type: "state", state: "connecting" });
      void connectUpstream(session);
    },
    message(ws: ServerWebSocket<VoiceSocketData>, raw: string | Buffer) {
      const session = sessions.get(ws);
      if (!session || session.closed) return;
      if (typeof raw !== "string") {
        if (raw.byteLength === 0 || raw.byteLength > MAX_AUDIO_FRAME_BYTES)
          return;
        const b64 = raw.toString("base64");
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
      } else if (msg.type === "speak" && typeof msg.text === "string") {
        if (!session.ready) return;
        session.speakingAllowed = true;
        recordEvent("voice_speak", {
          cid: session.cid,
          kind: "manual",
          chars: msg.text.length,
        });
        sendUpstream(session, {
          realtimeInput: { text: `[SPEAK] ${msg.text}` },
        });
      } else if (msg.type === "switch" && typeof msg.cid === "string") {
        clearFlushTimer(session);
        session.pendingUserTranscript = "";
        session.cid = msg.cid;
        void Promise.all([
          deps.getAgent(msg.cid).catch(() => null),
          deps.recentMessages(msg.cid, 2).catch(() => []),
        ]).then(([info, msgs]) => {
          if (session.closed) return;
          session.lastRepliedAt = info?.replied_at ?? null;
          const last = [...msgs].reverse().find((m) => m.role === "assistant");
          session.lastAssistantText = last?.text ?? "";
        });
      }
    },
    close(
      ws: ServerWebSocket<VoiceSocketData>,
      code?: number,
      reason?: string,
    ) {
      const session = sessions.get(ws);
      if (session) {
        recordEvent("voice_client_close", {
          cid: session.cid,
          code: code ?? 1000,
          reason: reason ?? "",
        });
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
