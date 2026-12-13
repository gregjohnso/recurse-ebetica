// Operator-only same-origin Gemini Live voice relay (/api/voice/ws).
// Keeps the stored Gemini API key strictly on the server, streams 16 kHz PCM
// audio up, forwards operator speech transcripts straight to the active agent
// with zero chatbot tool-turn latency, and streams the active agent's replies
// sentence-by-sentence over 24 kHz PCM with instant barge-in.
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
const LIVE_POLL_INTERVAL_MS = 150;
const WORKING_EVENT_INTERVAL_MS = 800;
const SUBSCRIBE_COALESCE_MS = 50;
const TRANSCRIPT_FLUSH_MS = 1500;
const DEDUPE_WINDOW_MS = 10_000;
const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
const MAX_SNIPPET_CHARS = 1600;
const MAX_SPEAK_CHARS = 1400;
const MIN_STREAM_SENTENCE_CHARS = 20;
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

export interface VoiceLiveState {
  status: string;
  runId: string | null;
  liveText: string;
  generationKey: string | null;
  toolRunning?: boolean;
  activity?: string | null;
  replied_at?: number | null;
}

const BASH_TOOL_RE = /^(?:bash|shell|exec|terminal)$/i;
const EDIT_TOOL_RE = /^(?:write|edit|apply_patch|patch|notebook_edit)$/i;
const READ_TOOL_RE = /^(?:read|grep|find|search|ls|glob)$/i;

export function extractAssistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) =>
      p &&
      typeof p === "object" &&
      (p as { type?: string }).type === "text" &&
      typeof (p as { text?: string }).text === "string"
        ? (p as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

export function describeVoiceActivity(
  live:
    | {
        tools?: readonly { name: string; status: string }[];
        nestedTools?: readonly { name: string; status: string }[];
        generation?: { message?: { content?: unknown } };
      }
    | undefined,
  runningShell: boolean,
): { activity: string; toolRunning: boolean } {
  const activeTools: string[] = [];
  for (const slot of live?.tools ?? []) {
    if (slot.status === "running" || slot.status === "pending")
      activeTools.push(slot.name);
  }
  for (const slot of live?.nestedTools ?? []) {
    if (slot.status === "running" || slot.status === "pending")
      activeTools.push(slot.name);
  }
  const content = live?.generation?.message?.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: string }).type === "toolCall" &&
        typeof (part as { name?: string }).name === "string"
      ) {
        activeTools.push((part as { name: string }).name);
      }
    }
  }
  if (runningShell || activeTools.some((n) => BASH_TOOL_RE.test(n))) {
    return { activity: "running a command", toolRunning: true };
  }
  if (activeTools.some((n) => EDIT_TOOL_RE.test(n))) {
    return { activity: "editing code", toolRunning: true };
  }
  if (activeTools.length > 0) {
    return {
      activity: activeTools.every((n) => READ_TOOL_RE.test(n))
        ? "reading code"
        : "working through tools",
      toolRunning: true,
    };
  }
  return { activity: "thinking", toolRunning: false };
}

interface VoiceRoutesDeps {
  apiKey(): Promise<string | null>;
  listAgents(): VoiceAgentSummary[];
  getAgent(cid: string): Promise<VoiceAgentSummary | null>;
  recentMessages(cid: string, limit: number): Promise<VoiceMessageSnippet[]>;
  liveState?(cid: string): Promise<VoiceLiveState | null>;
  subscribe?(cid: string, listener: () => void): () => void;
  deliver(cid: string, content: string): Promise<string | null>;
  log?(event: string, fields?: Record<string, unknown>): void;
  logFile?: string;
  signal?: AbortSignal;
  upstreamUrl?: string;
  watchIntervalMs?: number;
  livePollIntervalMs?: number;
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
  speakQueue: string[];
  pendingUserTranscript: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
  lastSentKey: string;
  lastSentAt: number;
  lastSpokenText: string;
  lastSpokenAt: number;
  lastRepliedAt: number | null;
  lastAssistantText: string;
  runningSince: number | null;
  wasRunning: boolean;
  runHasSpoken: boolean;
  spokenLength: number;
  streamedText: string;
  activeGenerationKey: string | null;
  lastWorkingSentAt: number;
  lastWakeAt: number;
  pollInFlight: boolean;
  pollDirty: boolean;
  watchTimer: ReturnType<typeof setTimeout> | null;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  unsubscribeView: (() => void) | null;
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

function hasUnclosedFence(prefix: string): boolean {
  const matches = prefix.match(/```/g);
  return matches !== null && matches.length % 2 === 1;
}

/**
 * Extract complete sentences from streaming assistant text starting at `fromIndex`.
 * Splits on `.`, `!`, `?` (followed by whitespace or end-of-stream, skipping
 * mid-stream path tails like `src/web/voice.` and unclosed code fences) or
 * paragraph breaks (`\n\n`) once the candidate has at least 20 trimmed chars.
 */
export function extractCompleteSentences(
  text: string,
  fromIndex: number,
): { sentences: string[]; nextIndex: number } {
  const sentences: string[] = [];
  let cursor = fromIndex;
  const len = text.length;
  let i = fromIndex;

  while (i < len) {
    if (text[i] === "\n") {
      let j = i;
      let newlines = 0;
      while (
        j < len &&
        (text[j] === "\n" ||
          text[j] === "\r" ||
          text[j] === " " ||
          text[j] === "\t")
      ) {
        if (text[j] === "\n") newlines++;
        j++;
      }
      if (newlines >= 2) {
        const candidate = text.slice(cursor, i).trim();
        if (
          candidate.length >= MIN_STREAM_SENTENCE_CHARS &&
          !hasUnclosedFence(text.slice(0, i))
        ) {
          sentences.push(candidate);
          cursor = j;
          i = j;
          continue;
        }
      }
      i++;
      continue;
    }

    const ch = text[i];
    if (ch === "." || ch === "!" || ch === "?") {
      let end = i + 1;
      while (
        end < len &&
        (text[end] === "." || text[end] === "!" || text[end] === "?")
      ) {
        end++;
      }
      while (
        end < len &&
        (text[end] === '"' ||
          text[end] === "'" ||
          text[end] === ")" ||
          text[end] === "]")
      ) {
        end++;
      }
      const atEnd = end === len;
      const followedBySpace = !atEnd && /\s/.test(text[end]!);
      if (atEnd || followedBySpace) {
        const isTrailingPathDot =
          atEnd &&
          ch === "." &&
          end === i + 1 &&
          /[/_\\][A-Za-z0-9_-]+$/.test(text.slice(cursor, i));
        const candidate = text.slice(cursor, end).trim();
        if (
          !isTrailingPathDot &&
          candidate.length >= MIN_STREAM_SENTENCE_CHARS &&
          !hasUnclosedFence(text.slice(0, end))
        ) {
          sentences.push(candidate);
          cursor = end;
          i = end;
          continue;
        }
      }
      i = end;
      continue;
    }

    i++;
  }

  return { sentences, nextIndex: cursor };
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
    "The operator always speaks English (en-US). Always transcribe and interpret operator speech strictly in English.",
    "NEVER answer, comment on, or react to the operator's spoken audio yourself.",
    "ONLY speak when you receive a text input starting with [SPEAK].",
    "When you receive [SPEAK], read the text after [SPEAK] STRICTLY VERBATIM word-for-word in a natural English voice, with zero paraphrasing, zero commentary, and zero additions; only skip raw markdown formatting characters like backticks or asterisks.",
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

  const clearWatchTimers = (session: VoiceSession) => {
    if (session.watchTimer) {
      clearTimeout(session.watchTimer);
      session.watchTimer = null;
    }
    if (session.wakeTimer) {
      clearTimeout(session.wakeTimer);
      session.wakeTimer = null;
    }
  };

  const detachSubscription = (session: VoiceSession) => {
    if (session.unsubscribeView) {
      try {
        session.unsubscribeView();
      } catch {}
      session.unsubscribeView = null;
    }
  };

  const resetStreamState = (session: VoiceSession) => {
    session.spokenLength = 0;
    session.streamedText = "";
    session.activeGenerationKey = null;
    session.runHasSpoken = false;
  };

  const closeSession = (
    session: VoiceSession,
    reason = "session closed",
  ): void => {
    if (session.closed) return;
    session.closed = true;
    session.ready = false;
    session.pendingAudio.length = 0;
    session.speakQueue.length = 0;
    clearFlushTimer(session);
    clearWatchTimers(session);
    detachSubscription(session);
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

  const dispatchNextSpeak = (
    session: VoiceSession,
    kind: "reply" | "manual" = "reply",
  ): boolean => {
    if (session.closed || !session.ready || session.speakingAllowed)
      return false;
    while (session.speakQueue.length > 0) {
      const next = session.speakQueue.shift()!;
      const spoken = trimSnippet(next, MAX_SPEAK_CHARS);
      if (!spoken) continue;
      session.lastSpokenText = `${session.lastSpokenText} ${spoken}`.slice(
        -1200,
      );
      session.lastSpokenAt = Date.now();
      session.speakingAllowed = true;
      if (kind === "reply") session.runHasSpoken = true;
      recordEvent("voice_speak", {
        cid: session.cid,
        kind,
        chars: spoken.length,
        queued: session.speakQueue.length,
      });
      sendUpstream(session, {
        realtimeInput: {
          text: `[SPEAK] ${spoken}`,
        },
      });
      return true;
    }
    return false;
  };

  const enqueueSpeak = (
    session: VoiceSession,
    text: string,
    kind: "reply" | "manual" = "reply",
  ): void => {
    const clean = trimSnippet(text, MAX_SPEAK_CHARS);
    if (!clean) return;
    session.speakQueue.push(clean);
    dispatchNextSpeak(session, kind);
  };

  const livePollDelayMs = (): number => {
    if (deps.livePollIntervalMs !== undefined) return deps.livePollIntervalMs;
    if (deps.watchIntervalMs !== undefined)
      return Math.min(LIVE_POLL_INTERVAL_MS, deps.watchIntervalMs);
    return LIVE_POLL_INTERVAL_MS;
  };

  const idleWatchDelayMs = (): number =>
    deps.watchIntervalMs ?? WATCH_INTERVAL_MS;

  const workingEventIntervalMs = (): number =>
    Math.min(
      WORKING_EVENT_INTERVAL_MS,
      deps.watchIntervalMs ?? WATCH_INTERVAL_MS,
    );

  const scheduleNextPoll = (session: VoiceSession) => {
    if (session.closed || !session.ready) return;
    if (session.watchTimer) clearTimeout(session.watchTimer);
    const delay = session.wasRunning ? livePollDelayMs() : idleWatchDelayMs();
    session.watchTimer = setTimeout(() => {
      session.watchTimer = null;
      void runCheck(session);
    }, delay);
  };

  const pollAgentOnce = async (session: VoiceSession): Promise<void> => {
    const cid = session.cid;
    if (!cid || session.closed || !session.ready) return;

    const live = deps.liveState
      ? await deps.liveState(cid).catch(() => null)
      : null;
    if (session.closed || session.cid !== cid) return;

    let status: string;
    let activity: string | null = null;
    let repliedAt: number | null = session.lastRepliedAt;
    let liveText = "";
    let generationKey: string | null = null;
    let toolRunning = false;

    if (live) {
      status = live.status;
      activity = live.activity ?? null;
      repliedAt = live.replied_at ?? session.lastRepliedAt;
      liveText = live.liveText ?? "";
      generationKey = live.generationKey ?? null;
      toolRunning = !!live.toolRunning;
    } else {
      const current = await deps.getAgent(cid).catch(() => null);
      if (!current || session.closed || session.cid !== cid) return;
      status = current.status;
      activity = current.activity ?? null;
      repliedAt = current.replied_at;
    }

    if (status === "running") {
      const now = Date.now();
      if (!session.wasRunning) {
        session.wasRunning = true;
        session.runningSince = now;
        session.lastWorkingSentAt = 0;
        resetStreamState(session);
      }

      if (
        generationKey !== null &&
        generationKey !== session.activeGenerationKey
      ) {
        session.activeGenerationKey = generationKey;
        session.spokenLength = 0;
        session.streamedText = "";
      }

      if (liveText) {
        if (
          session.spokenLength > 0 &&
          (liveText.length < session.spokenLength ||
            !liveText.startsWith(
              session.streamedText.slice(0, session.spokenLength),
            ))
        ) {
          session.spokenLength = 0;
          session.streamedText = "";
        }
        session.streamedText = liveText;
        const { sentences, nextIndex } = extractCompleteSentences(
          liveText,
          session.spokenLength,
        );
        if (sentences.length > 0) {
          session.spokenLength = nextIndex;
          for (const sentence of sentences) {
            enqueueSpeak(session, sentence, "reply");
          }
        }
      }

      const speakingNow =
        session.speakingAllowed || session.speakQueue.length > 0;
      const shouldEmitWorking =
        !speakingNow && (!session.runHasSpoken || toolRunning);
      if (
        shouldEmitWorking &&
        now - session.lastWorkingSentAt >= workingEventIntervalMs()
      ) {
        session.lastWorkingSentAt = now;
        const elapsedSec = Math.floor(
          (now - (session.runningSince ?? now)) / 1000,
        );
        sendClient(session.ws, {
          type: "working",
          elapsedSec,
          activity,
        });
      }
      return;
    }

    const justFinished = session.wasRunning;
    session.wasRunning = false;
    session.runningSince = null;

    const msgs = await deps.recentMessages(cid, 3).catch(() => []);
    if (session.closed || session.cid !== cid) return;
    const last = [...msgs].reverse().find((m) => m.role === "assistant");
    const nextText = last?.text ?? "";
    const textChanged = !!nextText && nextText !== session.lastAssistantText;

    if (textChanged) {
      session.lastRepliedAt = repliedAt;
      session.lastAssistantText = nextText;
      let tail = nextText;
      if (
        session.spokenLength > 0 &&
        session.spokenLength <= nextText.length &&
        nextText.startsWith(session.streamedText.slice(0, session.spokenLength))
      ) {
        tail = nextText.slice(session.spokenLength);
      }
      resetStreamState(session);
      const cleanTail = trimSnippet(tail, MAX_SPEAK_CHARS);
      if (cleanTail) {
        enqueueSpeak(session, cleanTail, "reply");
      }
    } else if (justFinished) {
      resetStreamState(session);
    }
  };

  const runCheck = async (session: VoiceSession): Promise<void> => {
    if (session.closed || !session.ready || !session.cid) return;
    if (session.pollInFlight) {
      session.pollDirty = true;
      return;
    }
    session.pollInFlight = true;
    try {
      do {
        session.pollDirty = false;
        if (session.closed || !session.ready || !session.cid) break;
        await pollAgentOnce(session);
      } while (session.pollDirty && !session.closed && session.ready);
    } catch {
    } finally {
      session.pollInFlight = false;
      if (!session.closed && session.ready) scheduleNextPoll(session);
    }
  };

  const wakeFromSubscription = (session: VoiceSession) => {
    if (session.closed || !session.ready) return;
    const now = Date.now();
    const elapsed = now - session.lastWakeAt;
    if (elapsed >= SUBSCRIBE_COALESCE_MS) {
      session.lastWakeAt = now;
      if (session.wakeTimer) {
        clearTimeout(session.wakeTimer);
        session.wakeTimer = null;
      }
      void runCheck(session);
      return;
    }
    if (!session.wakeTimer) {
      session.wakeTimer = setTimeout(() => {
        session.wakeTimer = null;
        session.lastWakeAt = Date.now();
        void runCheck(session);
      }, SUBSCRIBE_COALESCE_MS - elapsed);
    }
  };

  const attachSubscription = (session: VoiceSession) => {
    detachSubscription(session);
    if (!session.cid || !deps.subscribe || session.closed) return;
    session.unsubscribeView = deps.subscribe(session.cid, () =>
      wakeFromSubscription(session),
    );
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
    session.speakingAllowed = false;
    session.speakQueue.length = 0;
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
      void runCheck(session);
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
              languageCode: "en-US",
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: session.voice },
              },
            },
          },
          inputAudioTranscription: { languageCodes: ["en-US"] },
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
        attachSubscription(session);
        scheduleNextPoll(session);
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
        session.speakQueue.length = 0;
        sendClient(session.ws, { type: "interrupted" });
      }

      if (sc.inputTranscription?.text) {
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
          dispatchNextSpeak(session, "reply");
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
        speakQueue: [],
        pendingUserTranscript: "",
        flushTimer: null,
        lastSentKey: "",
        lastSentAt: 0,
        lastSpokenText: "",
        lastSpokenAt: 0,
        lastRepliedAt: null,
        lastAssistantText: "",
        runningSince: null,
        wasRunning: false,
        runHasSpoken: false,
        spokenLength: 0,
        streamedText: "",
        activeGenerationKey: null,
        lastWorkingSentAt: 0,
        lastWakeAt: 0,
        pollInFlight: false,
        pollDirty: false,
        watchTimer: null,
        wakeTimer: null,
        unsubscribeView: null,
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
        enqueueSpeak(session, msg.text, "manual");
      } else if (msg.type === "switch" && typeof msg.cid === "string") {
        clearFlushTimer(session);
        session.pendingUserTranscript = "";
        session.speakQueue.length = 0;
        session.wasRunning = false;
        session.runningSince = null;
        session.lastWorkingSentAt = 0;
        resetStreamState(session);
        session.cid = msg.cid;
        attachSubscription(session);
        void Promise.all([
          deps.getAgent(msg.cid).catch(() => null),
          deps.recentMessages(msg.cid, 2).catch(() => []),
        ]).then(([info, msgs]) => {
          if (session.closed || session.cid !== msg.cid) return;
          session.lastRepliedAt = info?.replied_at ?? null;
          const last = [...msgs].reverse().find((m) => m.role === "assistant");
          session.lastAssistantText = last?.text ?? "";
          void runCheck(session);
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
