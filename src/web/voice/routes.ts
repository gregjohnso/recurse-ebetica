// Operator-only same-origin voice routes (/api/voice/status, /api/voice/ws).
// Provider-agnostic session bridge: handles auth, origin validation, sentence
// streaming, subscribeView wakeups, echo/dedupe guards, manual agent switching,
// structured voice.jsonl logging, and relay/live modes over VoiceProvider.

import type { ServerWebSocket } from "bun";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { authMethod } from "../request";
import { HttpError, jsonResponse, type Exchange, type Router } from "../router";
import { createGeminiLiveProvider } from "./gemini_live";
import {
  DEFAULT_LIVE_THINKING_LEVEL,
  VOICE_MODES,
  VOICE_THINKING_LEVELS,
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
  type VoiceMode,
  type VoiceProvider,
  type VoiceThinkingLevel,
  type VoiceToolCall,
  type VoiceToolResponse,
} from "./provider";
import {
  LIVE_CONNECT_MESSAGES,
  LIVE_SWITCH_MESSAGES,
  LIVE_TOOL_DECLARATIONS,
  MAX_SNIPPET_CHARS,
  MAX_SPEAK_CHARS,
  VOICE_WORK_PREFIX,
  buildLiveContextSwitchNote,
  buildLiveSystemInstruction,
  buildRelaySystemInstruction,
  extractCompleteSentences,
  isSelfEcho,
  isShortAgentUpdate,
  isVerbatimLongEcho,
  transcriptFlushDelayMs,
  trimSnippet,
  type VoiceAgentSummary,
  type VoiceLiveState,
  type VoiceMessageSnippet,
} from "./relay_helpers";

const DEFAULT_VOICE_MODE: VoiceMode = "relay";
const WATCH_INTERVAL_MS = 800;
const LIVE_POLL_INTERVAL_MS = 150;
const WORKING_EVENT_INTERVAL_MS = 800;
const SUBSCRIBE_COALESCE_MS = 50;
const DEDUPE_WINDOW_MS = 10_000;
const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
const VOICE_MESSAGE_PREFIX = "[voice] ";
const POLL_RECENT_MESSAGES = 8;

export interface VoiceSocketData {
  readonly kind: "voice";
  cid: string;
  voice: string;
  mode: VoiceMode;
  provider?: string;
  thinking?: VoiceThinkingLevel;
}

export interface VoiceRoutesDeps {
  providers?: readonly VoiceProvider[];
  apiKey?(): Promise<string | null>;
  upstreamUrl?: string;
  listAgents(): VoiceAgentSummary[];
  getAgent(cid: string): Promise<VoiceAgentSummary | null>;
  recentMessages(cid: string, limit: number): Promise<VoiceMessageSnippet[]>;
  liveState?(cid: string): Promise<VoiceLiveState | null>;
  subscribe?(cid: string, listener: () => void): () => void;
  deliver(cid: string, content: string): Promise<string | null>;
  recordVoiceTurn?(
    cid: string,
    role: "user" | "assistant",
    text: string,
  ): Promise<boolean | void>;
  log?(event: string, fields?: Record<string, unknown>): void;
  logFile?: string;
  signal?: AbortSignal;
  watchIntervalMs?: number;
  livePollIntervalMs?: number;
  transcriptFlushMs?: number;
}

interface VoiceSession {
  ws: ServerWebSocket<VoiceSocketData>;
  connection: VoiceBackendConnection | null;
  providerId: string | null;
  cid: string;
  voice: string;
  mode: VoiceMode;
  thinkingLevel: VoiceThinkingLevel;
  ready: boolean;
  closed: boolean;
  speakingAllowed: boolean;
  speakQueue: string[];
  pendingUserTranscript: string;
  liveUserBuffer: string;
  liveAssistantBuffer: string;
  liveAssistantNeedsSpace: boolean;
  lastLiveUserKey: string;
  lastLiveUserAt: number;
  seenAssistantTexts: Set<string>;
  persistChain: Promise<void>;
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

function isOperatorRequest(ex: Exchange): boolean {
  const method = authMethod(ex);
  return method === "cookie" || method === "tailscale" || method === "local";
}

function isAgentMarkedRequest(ex: Exchange): boolean {
  return (
    ex.request.headers.has("x-recurse-agent") ||
    ex.request.headers.has("x-recurse-agent-caller") ||
    ex.state.backend_agent != null
  );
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

export function registerVoiceRoutes(router: Router, deps: VoiceRoutesDeps) {
  const providers: readonly VoiceProvider[] =
    deps.providers && deps.providers.length > 0
      ? deps.providers
      : deps.apiKey
        ? [
            createGeminiLiveProvider({
              apiKey: deps.apiKey,
              upstreamUrl: deps.upstreamUrl,
            }),
          ]
        : [];
  const providerById = new Map<string, VoiceProvider>();
  for (const p of providers) providerById.set(p.capabilities.id, p);

  const resolveDefaultProvider = async (): Promise<VoiceProvider | null> => {
    for (const p of providers) {
      if (await p.isAvailable().catch(() => false)) return p;
    }
    return providers[0] ?? null;
  };

  const resolveProvider = async (
    requestedId?: string | null,
  ): Promise<VoiceProvider | null> => {
    if (requestedId) return providerById.get(requestedId) ?? null;
    return resolveDefaultProvider();
  };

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

  const rememberAssistantText = (session: VoiceSession, text: string) => {
    const clean = text.trim();
    if (!clean) return;
    session.seenAssistantTexts.add(clean);
    if (session.seenAssistantTexts.size > 64) {
      const oldest = session.seenAssistantTexts.values().next().value;
      if (oldest !== undefined) session.seenAssistantTexts.delete(oldest);
    }
  };

  const persistLiveTurn = async (
    session: VoiceSession,
    targetCid = session.cid,
    skipEcho = false,
  ): Promise<void> => {
    const rawUser = session.liveUserBuffer;
    const rawAssistant = session.liveAssistantBuffer;

    session.liveUserBuffer = "";
    session.liveAssistantBuffer = "";
    session.liveAssistantNeedsSpace = false;

    if (session.mode !== "live" || !targetCid || !deps.recordVoiceTurn) return;

    const userText = rawUser.replace(/\s+/g, " ").trim();
    const assistantText = rawAssistant.replace(/\s+/g, " ").trim();

    let persistUser: string | null = null;
    if (userText.length >= 2) {
      const elapsedSinceSpoken = Date.now() - session.lastSpokenAt;
      // Suppress short echo when Live did not reply, and always suppress
      // unmistakable long (>=36 char) verbatim self-echoes even if Live
      // responded to itself. Never drop explicit spoken commands ahead of
      // send_to_agent.
      const isEcho =
        !skipEcho &&
        (isVerbatimLongEcho(
          userText,
          session.lastSpokenText,
          elapsedSinceSpoken,
        ) ||
          (!assistantText &&
            isSelfEcho(userText, session.lastSpokenText, elapsedSinceSpoken)));
      const norm = `${targetCid}\n${userText.toLowerCase()}`;
      const now = Date.now();
      const dup =
        session.lastLiveUserKey === norm &&
        now - session.lastLiveUserAt < DEDUPE_WINDOW_MS;
      if (!isEcho && !dup) {
        session.lastLiveUserKey = norm;
        session.lastLiveUserAt = now;
        persistUser = userText;
      }
    }

    const persistAssistant = assistantText.length >= 2 ? assistantText : null;
    if (!persistUser && !persistAssistant) return;

    if (persistAssistant) {
      rememberAssistantText(session, persistAssistant);
      session.lastSpokenText =
        `${session.lastSpokenText} ${persistAssistant}`.slice(-1200);
      session.lastSpokenAt = Date.now();
    }

    const record = deps.recordVoiceTurn;
    const job = session.persistChain.then(async () => {
      if (persistUser) {
        await record(targetCid, "user", persistUser).catch(() => {});
        recordEvent("voice_turn_recorded", {
          cid: targetCid,
          role: "user",
          chars: persistUser.length,
        });
      }
      if (persistAssistant) {
        await record(targetCid, "assistant", persistAssistant).catch(() => {});
        recordEvent("voice_turn_recorded", {
          cid: targetCid,
          role: "assistant",
          chars: persistAssistant.length,
        });
      }
    });
    session.persistChain = job.catch(() => {});
    await job;
  };

  const closeSession = (
    session: VoiceSession,
    reason = "session closed",
  ): void => {
    if (session.closed) return;
    if (
      session.mode === "live" &&
      (session.liveUserBuffer || session.liveAssistantBuffer)
    ) {
      void persistLiveTurn(session);
    }
    session.closed = true;
    session.ready = false;
    session.pendingAudio.length = 0;
    session.speakQueue.length = 0;
    clearFlushTimer(session);
    clearWatchTimers(session);
    detachSubscription(session);
    if (session.connection) {
      const conn = session.connection;
      session.connection = null;
      try {
        conn.close(reason);
      } catch {}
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
      session.connection?.sendText(`[SPEAK] ${spoken}`);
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

      if (session.mode === "relay" && liveText) {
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
        session.mode === "relay" &&
        (session.speakingAllowed || session.speakQueue.length > 0);
      const shouldEmitWorking =
        session.mode === "live" ||
        (!speakingNow && (!session.runHasSpoken || toolRunning));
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

    const msgs = await deps
      .recentMessages(cid, POLL_RECENT_MESSAGES)
      .catch(() => []);
    if (session.closed || session.cid !== cid) return;
    const last = [...msgs]
      .reverse()
      .find(
        (m) =>
          m.role === "assistant" &&
          !m.fromVoice &&
          !session.seenAssistantTexts.has(m.text.trim()),
      );
    const nextText = last?.text ?? "";
    const trimmedNext = nextText.trim();
    const textChanged =
      !!trimmedNext &&
      nextText !== session.lastAssistantText &&
      !session.seenAssistantTexts.has(trimmedNext);

    if (textChanged) {
      session.lastRepliedAt = repliedAt;
      session.lastAssistantText = nextText;
      rememberAssistantText(session, nextText);
      if (session.mode === "live") {
        resetStreamState(session);
        const summary = trimSnippet(nextText, MAX_SPEAK_CHARS);
        if (summary) {
          const shortUpdate = isShortAgentUpdate(nextText);
          session.lastSpokenText = `${session.lastSpokenText} ${summary}`.slice(
            -1200,
          );
          session.lastSpokenAt = Date.now();
          recordEvent("voice_speak", {
            cid: session.cid,
            kind: shortUpdate ? "agent_update_short" : "agent_update",
            chars: summary.length,
          });
          session.connection?.sendText(
            shortUpdate
              ? `[AGENT_UPDATE_SHORT] Your background work finished with a short result (speak it directly in first person): ${summary}`
              : `[AGENT_UPDATE] Your background work finished with a detailed result (give a crisp 1-2 sentence first-person spoken summary; full details are folded in the thread): ${summary}`,
          );
        }
        return;
      }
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

  const handleLiveToolCalls = async (
    session: VoiceSession,
    calls: readonly VoiceToolCall[],
  ) => {
    const responses: VoiceToolResponse[] = [];
    for (const call of calls) {
      const name = call.name;
      const args = call.args ?? {};
      if (!name) continue;
      sendClient(session.ws, { type: "state", state: "tool", detail: name });
      recordEvent("voice_tool", { cid: session.cid, tool: name });
      try {
        if (name === "send_to_agent") {
          const targetCid =
            typeof args.agent_id === "string" && args.agent_id.trim()
              ? args.agent_id.trim()
              : session.cid;
          const message =
            typeof args.message === "string" ? args.message.trim() : "";
          if (!targetCid || !message) {
            responses.push({
              id: call.id,
              name,
              response: {
                ok: false,
                error: "target agent and message required",
              },
            });
            continue;
          }
          if (
            targetCid === session.cid &&
            (session.liveUserBuffer.trim() ||
              session.liveAssistantBuffer.trim())
          ) {
            await persistLiveTurn(session, targetCid, true);
          }
          await deps.deliver(targetCid, `${VOICE_WORK_PREFIX}${message}`);
          recordEvent("voice_sent", {
            cid: targetCid,
            chars: message.length,
            mode: "live",
          });
          const info = await deps.getAgent(targetCid).catch(() => null);
          sendClient(session.ws, {
            type: "sent",
            agent: info?.title || targetCid,
            message: trimSnippet(message, 140),
          });
          if (targetCid === session.cid) void runCheck(session);
          responses.push({
            id: call.id,
            name,
            response: {
              ok: true,
              agent_id: targetCid,
              agent_title: info?.title || targetCid,
              queued: true,
            },
            scheduling: "SILENT",
          });
        } else if (name === "read_agent_reply") {
          const targetCid =
            typeof args.agent_id === "string" && args.agent_id.trim()
              ? args.agent_id.trim()
              : session.cid;
          const limit = Math.max(1, Math.min(8, Number(args.limit) || 4));
          const [info, msgs] = targetCid
            ? await Promise.all([
                deps.getAgent(targetCid).catch(() => null),
                deps.recentMessages(targetCid, limit).catch(() => []),
              ])
            : [null, []];
          responses.push({
            id: call.id,
            name,
            response: {
              agent: info,
              messages: msgs.map((m) => ({
                role: m.role,
                text: trimSnippet(m.text, MAX_SNIPPET_CHARS),
              })),
            },
          });
        } else if (name === "list_agents") {
          responses.push({
            id: call.id,
            name,
            response: {
              agents: deps.listAgents().slice(0, 20),
            },
          });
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
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
    }
    if (!session.closed && responses.length > 0) {
      session.connection?.sendToolResponses(responses);
    }
  };

  const flushUserTranscript = async (session: VoiceSession) => {
    clearFlushTimer(session);
    if (session.mode !== "relay") {
      session.pendingUserTranscript = "";
      return;
    }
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

  const handleBackendEvent = (
    session: VoiceSession,
    provider: VoiceProvider,
    agent: VoiceAgentSummary | null,
    ev: VoiceBackendEvent,
  ): void => {
    if (session.closed) return;

    switch (ev.type) {
      case "ready": {
        session.ready = true;
        if (session.mode === "live") session.speakingAllowed = true;
        const agentTitle = agent?.title || session.cid || null;
        recordEvent("voice_ready", {
          cid: session.cid,
          provider: provider.capabilities.id,
          voice: session.voice,
          mode: session.mode,
          ...(session.mode === "live"
            ? { thinking: session.thinkingLevel }
            : {}),
          agentTitle,
        });
        sendClient(session.ws, {
          type: "state",
          state: "ready",
          provider: provider.capabilities.id,
          mode: session.mode,
          ...(session.mode === "live"
            ? { thinking: session.thinkingLevel }
            : {}),
          agentTitle,
        });
        for (const chunk of session.pendingAudio.splice(0)) {
          session.connection?.sendAudio(chunk);
        }
        attachSubscription(session);
        scheduleNextPoll(session);
        return;
      }

      case "toolCalls": {
        if (session.mode === "live" && ev.calls.length > 0) {
          void handleLiveToolCalls(session, ev.calls);
        }
        return;
      }

      case "goAway": {
        recordEvent("voice_upstream_close", {
          cid: session.cid,
          provider: provider.capabilities.id,
          code: 1000,
          reason: "goAway",
        });
        sendClient(session.ws, {
          type: "state",
          state: "error",
          detail: ev.detail || "Voice session limit reached — reconnecting…",
          recoverable: true,
        });
        closeSession(session, "goAway");
        try {
          session.ws.close(1012, "goAway");
        } catch {}
        return;
      }

      case "interrupted": {
        if (session.mode === "live") {
          void persistLiveTurn(session);
        } else {
          session.speakingAllowed = false;
          session.speakQueue.length = 0;
        }
        sendClient(session.ws, { type: "interrupted" });
        return;
      }

      case "transcript": {
        if (ev.role === "user") {
          sendClient(session.ws, {
            type: "transcript",
            role: "user",
            text: ev.text,
          });
          if (session.mode === "live") {
            session.liveUserBuffer += ev.text;
          } else {
            session.pendingUserTranscript += ev.text;
            // Flush straight to the active agent once the operator pauses speaking
            // — shorter pause after terminal punctuation, longer mid-clause.
            clearFlushTimer(session);
            session.flushTimer = setTimeout(
              () => {
                void flushUserTranscript(session);
              },
              transcriptFlushDelayMs(
                session.pendingUserTranscript,
                deps.transcriptFlushMs,
              ),
            );
          }
          return;
        }
        // In live mode the backend speaks directly; in relay mode strictly gate
        // output so only active-agent [SPEAK] replies play aloud.
        if (session.mode === "live" || session.speakingAllowed) {
          if (session.mode === "live") {
            if (
              session.liveAssistantNeedsSpace &&
              session.liveAssistantBuffer &&
              !/\s$/.test(session.liveAssistantBuffer) &&
              !/^\s/.test(ev.text)
            ) {
              session.liveAssistantBuffer += " ";
            }
            session.liveAssistantNeedsSpace = false;
            session.liveAssistantBuffer += ev.text;
          }
          session.lastSpokenText = (session.lastSpokenText + ev.text).slice(
            -1200,
          );
          session.lastSpokenAt = Date.now();
          sendClient(session.ws, {
            type: "transcript",
            role: "assistant",
            text: ev.text,
          });
        }
        return;
      }

      case "audio": {
        if (session.mode === "live" || session.speakingAllowed) {
          sendClient(session.ws, {
            type: "audio",
            data: ev.data,
            sampleRate: ev.sampleRate,
            mimeType: `audio/pcm;rate=${ev.sampleRate}`,
          });
        }
        return;
      }

      case "turnComplete": {
        if (session.mode === "live") {
          if (ev.idle === false) {
            session.liveAssistantNeedsSpace = true;
            sendClient(session.ws, { type: "turnComplete", idle: false });
          } else {
            void persistLiveTurn(session).finally(() => {
              if (!session.closed) {
                sendClient(session.ws, { type: "turnComplete", idle: true });
              }
            });
          }
        } else if (session.speakingAllowed) {
          session.speakingAllowed = false;
          sendClient(session.ws, { type: "turnComplete" });
          dispatchNextSpeak(session, "reply");
        } else {
          void flushUserTranscript(session);
        }
        return;
      }

      case "error": {
        recordEvent("voice_upstream_error", {
          cid: session.cid,
          provider: provider.capabilities.id,
          detail: ev.detail,
        });
        sendClient(session.ws, {
          type: "state",
          state: "error",
          detail: ev.detail,
          recoverable: ev.recoverable,
        });
        if (!ev.recoverable) {
          closeSession(session, ev.detail);
          try {
            session.ws.close(1011, ev.detail.slice(0, 120));
          } catch {}
        }
        return;
      }

      case "close": {
        const reason = ev.reason || `code ${ev.code}`;
        recordEvent("voice_upstream_close", {
          cid: session.cid,
          provider: provider.capabilities.id,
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
        return;
      }
    }
  };

  const connectBackend = async (session: VoiceSession) => {
    const provider = await resolveProvider(session.providerId);
    if (!provider) {
      recordEvent("voice_upstream_error", {
        cid: session.cid,
        detail: "no_voice_provider",
      });
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail: "No voice provider configured.",
        recoverable: false,
      });
      try {
        session.ws.close(1011, "no voice provider");
      } catch {}
      return;
    }
    session.providerId = provider.capabilities.id;

    const isLive = session.mode === "live";
    const recentLimit = isLive ? LIVE_CONNECT_MESSAGES : POLL_RECENT_MESSAGES;
    const [agent, recent] = session.cid
      ? await Promise.all([
          deps.getAgent(session.cid).catch(() => null),
          deps.recentMessages(session.cid, recentLimit).catch(() => []),
        ])
      : [null, []];
    if (session.closed) return;

    session.lastRepliedAt = agent?.replied_at ?? null;
    for (const m of recent) {
      if (m.role === "assistant") rememberAssistantText(session, m.text);
    }
    const latestAssistant = [...recent]
      .reverse()
      .find((m) => m.role === "assistant" && !m.fromVoice);
    session.lastAssistantText = latestAssistant?.text ?? "";

    const systemInstruction = isLive
      ? buildLiveSystemInstruction(agent, recent, deps.listAgents())
      : buildRelaySystemInstruction(agent);

    const queuedEvents: VoiceBackendEvent[] = [];
    let attached = false;
    let connection: VoiceBackendConnection;
    try {
      connection = await provider.connect(
        {
          voice: session.voice,
          mode: session.mode,
          systemInstruction,
          ...(isLive
            ? {
                tools: LIVE_TOOL_DECLARATIONS,
                thinkingLevel: session.thinkingLevel,
              }
            : {}),
        },
        (ev) => {
          if (!attached) {
            queuedEvents.push(ev);
            return;
          }
          handleBackendEvent(session, provider, agent, ev);
        },
      );
    } catch (error) {
      if (session.closed) return;
      const detail = error instanceof Error ? error.message : String(error);
      const recoverable =
        error instanceof VoiceConnectError ? error.recoverable : false;
      recordEvent("voice_upstream_error", {
        cid: session.cid,
        provider: provider.capabilities.id,
        detail,
      });
      sendClient(session.ws, {
        type: "state",
        state: "error",
        detail,
        recoverable,
      });
      closeSession(session, "connect failed");
      try {
        session.ws.close(recoverable ? 1012 : 1011, detail.slice(0, 120));
      } catch {}
      return;
    }

    if (session.closed) {
      connection.close("client closed");
      return;
    }
    session.connection = connection;
    attached = true;
    for (const ev of queuedEvents) {
      if (session.closed) break;
      handleBackendEvent(session, provider, agent, ev);
    }
  };

  router.get("/api/voice/status", async (ex) => {
    if (!isOperatorRequest(ex) || isAgentMarkedRequest(ex))
      throw new HttpError(403, "operator authentication required");
    const statuses = await Promise.all(
      providers.map(async (p) => ({
        id: p.capabilities.id,
        label: p.capabilities.label,
        model: p.capabilities.model,
        available: await p.isAvailable().catch(() => false),
        voices: [...p.capabilities.voices],
        defaultVoice: p.capabilities.defaultVoice,
        modes: [...p.capabilities.modes],
        inputSampleRate: p.capabilities.inputSampleRate,
        outputSampleRate: p.capabilities.outputSampleRate,
        ...(p.capabilities.thinkingLevels
          ? {
              thinkingLevels: [...p.capabilities.thinkingLevels],
              defaultThinkingLevel:
                p.capabilities.defaultThinkingLevel ??
                DEFAULT_LIVE_THINKING_LEVEL,
            }
          : {}),
      })),
    );
    const defaultStatus =
      statuses.find((s) => s.available) ?? statuses[0] ?? null;
    return jsonResponse({
      available: statuses.some((s) => s.available),
      provider: defaultStatus?.id ?? null,
      model: defaultStatus?.model ?? null,
      voices: defaultStatus?.voices ?? [],
      modes: defaultStatus?.modes ?? [...VOICE_MODES],
      ...(defaultStatus && "thinkingLevels" in defaultStatus
        ? {
            thinkingLevels: defaultStatus.thinkingLevels,
            defaultThinkingLevel: defaultStatus.defaultThinkingLevel,
          }
        : {}),
      providers: statuses,
    });
  });

  router.get("/api/voice/ws", async (ex) => {
    if (!isOperatorRequest(ex) || isAgentMarkedRequest(ex))
      throw new HttpError(403, "operator authentication required");
    if (!sameOriginAllowed(ex.request))
      throw new HttpError(403, "cross-origin WebSocket rejected");
    if (!ex.upgrade) throw new HttpError(426, "WebSocket upgrade unavailable");

    const requestedProvider = ex.url.searchParams.get("provider")?.trim() ?? "";
    const chosen = await resolveProvider(requestedProvider || null);
    if (requestedProvider && !chosen) {
      throw new HttpError(400, `unknown voice provider: ${requestedProvider}`);
    }

    const cid = ex.url.searchParams.get("cid") ?? "";
    const requestedVoice = ex.url.searchParams.get("voice") ?? "";
    const voice =
      chosen && chosen.capabilities.voices.includes(requestedVoice)
        ? requestedVoice
        : (chosen?.capabilities.defaultVoice ?? requestedVoice);

    const requestedMode = ex.url.searchParams.get("mode") ?? "";
    const allowedModes: readonly VoiceMode[] =
      chosen?.capabilities.modes ?? VOICE_MODES;
    const defaultMode: VoiceMode = allowedModes[0] ?? DEFAULT_VOICE_MODE;
    const mode: VoiceMode = allowedModes.includes(requestedMode as VoiceMode)
      ? (requestedMode as VoiceMode)
      : defaultMode;

    const requestedThinking =
      ex.url.searchParams.get("thinking")?.trim().toLowerCase() ?? "";
    const allowedThinking: readonly VoiceThinkingLevel[] =
      chosen?.capabilities.thinkingLevels ?? VOICE_THINKING_LEVELS;
    const thinking: VoiceThinkingLevel | undefined =
      requestedThinking &&
      allowedThinking.includes(requestedThinking as VoiceThinkingLevel)
        ? (requestedThinking as VoiceThinkingLevel)
        : undefined;

    const data: VoiceSocketData = {
      kind: "voice",
      cid,
      voice,
      mode,
      ...(requestedProvider || (chosen && chosen !== providers[0])
        ? { provider: chosen?.capabilities.id }
        : {}),
      ...(thinking ? { thinking } : {}),
    };
    if (!ex.upgrade(data))
      throw new HttpError(426, "WebSocket upgrade required");
    return new Response(null, { status: 101 });
  });

  const websocket = {
    open(ws: ServerWebSocket<VoiceSocketData>) {
      const mode: VoiceMode = VOICE_MODES.includes(ws.data.mode)
        ? ws.data.mode
        : DEFAULT_VOICE_MODE;
      const initialProvider = ws.data.provider
        ? providerById.get(ws.data.provider)
        : providers[0];
      const thinkingLevel: VoiceThinkingLevel =
        ws.data.thinking && VOICE_THINKING_LEVELS.includes(ws.data.thinking)
          ? ws.data.thinking
          : (initialProvider?.capabilities.defaultThinkingLevel ??
            DEFAULT_LIVE_THINKING_LEVEL);
      const session: VoiceSession = {
        ws,
        connection: null,
        providerId: ws.data.provider ?? null,
        cid: ws.data.cid,
        voice:
          ws.data.voice || initialProvider?.capabilities.defaultVoice || "",
        mode,
        thinkingLevel,
        ready: false,
        closed: false,
        speakingAllowed: mode === "live",
        speakQueue: [],
        pendingUserTranscript: "",
        liveUserBuffer: "",
        liveAssistantBuffer: "",
        liveAssistantNeedsSpace: false,
        lastLiveUserKey: "",
        lastLiveUserAt: 0,
        seenAssistantTexts: new Set(),
        persistChain: Promise.resolve(),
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
      recordEvent("voice_open", {
        cid: session.cid,
        voice: session.voice,
        mode: session.mode,
        ...(session.mode === "live" ? { thinking: session.thinkingLevel } : {}),
        ...(session.providerId ? { provider: session.providerId } : {}),
      });
      sendClient(ws, { type: "state", state: "connecting" });
      void connectBackend(session);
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
        session.connection?.sendAudio(b64);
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
        session.connection?.sendAudio(msg.data);
      } else if (msg.type === "speak" && typeof msg.text === "string") {
        if (!session.ready) return;
        if (session.mode === "live") {
          const clean = trimSnippet(msg.text, MAX_SPEAK_CHARS);
          if (clean) {
            recordEvent("voice_speak", {
              cid: session.cid,
              kind: "manual",
              chars: clean.length,
            });
            session.connection?.sendText(clean);
          }
        } else {
          enqueueSpeak(session, msg.text, "manual");
        }
      } else if (msg.type === "switch" && typeof msg.cid === "string") {
        const prevCid = session.cid;
        const nextCid = msg.cid.trim();
        if (nextCid === prevCid) return;
        if (
          session.mode === "live" &&
          (session.liveUserBuffer || session.liveAssistantBuffer)
        ) {
          void persistLiveTurn(session, prevCid);
        }
        clearFlushTimer(session);
        session.pendingUserTranscript = "";
        session.speakQueue.length = 0;
        if (session.mode === "relay") session.speakingAllowed = false;
        session.wasRunning = false;
        session.runningSince = null;
        session.lastWorkingSentAt = 0;
        session.lastRepliedAt = null;
        session.lastAssistantText = "";
        session.seenAssistantTexts.clear();
        resetStreamState(session);
        session.cid = nextCid;
        recordEvent("voice_switch", { from: prevCid, to: nextCid });
        attachSubscription(session);
        if (!nextCid) {
          sendClient(session.ws, { type: "switched", cid: "", title: "" });
          return;
        }
        const switchLimit =
          session.mode === "live" ? LIVE_SWITCH_MESSAGES : POLL_RECENT_MESSAGES;
        void Promise.all([
          deps.getAgent(nextCid).catch(() => null),
          deps.recentMessages(nextCid, switchLimit).catch(() => []),
        ]).then(([info, msgs]) => {
          if (session.closed || session.cid !== nextCid) return;
          const title = info?.title || nextCid;
          session.lastRepliedAt = info?.replied_at ?? null;
          for (const m of msgs) {
            if (m.role === "assistant") rememberAssistantText(session, m.text);
          }
          const last = [...msgs]
            .reverse()
            .find((m) => m.role === "assistant" && !m.fromVoice);
          session.lastAssistantText = last?.text ?? "";
          sendClient(session.ws, { type: "switched", cid: nextCid, title });
          if (session.mode === "live" && session.ready) {
            const note = buildLiveContextSwitchNote(
              info,
              nextCid,
              msgs,
              deps.listAgents(),
            );
            session.connection?.sendText(note);
          }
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
