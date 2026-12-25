// Event-driven Live voice session bridge. Subscribes to conversation updates,
// tracks coding-agent replies strictly by monotonic EntryId watermark (zero
// idle polling, zero string dedupe), executes Live tool calls, and persists
// spoken turns via recordVoiceTurn.

import type { ServerWebSocket } from "bun";
import {
  DEFAULT_LIVE_THINKING_LEVEL,
  VOICE_THINKING_LEVELS,
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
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
  isShortAgentUpdate,
  trimSnippet,
  type VoiceAgentSearchHit,
  type VoiceAgentSummary,
  type VoiceLiveState,
  type VoiceMessageSnippet,
  type VoiceWorkspaceContext,
} from "./prompts";

const STATUS_TIMER_MS = 1000;
const SUBSCRIBE_COALESCE_MS = 50;
const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
const POLL_RECENT_MESSAGES = 8;

export interface VoiceSocketData {
  readonly kind: "voice";
  cid: string;
  voice: string;
  provider?: string;
  thinking?: VoiceThinkingLevel;
}

export interface VoiceTurnMeta {
  provider: string;
  model: string;
  turnId?: string;
}

export interface VoiceSessionDeps {
  listAgents(): VoiceAgentSummary[];
  searchAgents?(query: string, limit: number): Promise<VoiceAgentSearchHit[]>;
  getAgent(cid: string): Promise<VoiceAgentSummary | null>;
  workspaceContext?(cid: string): Promise<VoiceWorkspaceContext | null>;
  recentMessages(cid: string, limit: number): Promise<VoiceMessageSnippet[]>;
  liveState?(cid: string): Promise<VoiceLiveState | null>;
  subscribe?(cid: string, listener: () => void): () => void;
  deliver(cid: string, content: string): Promise<string | null>;
  recordVoiceTurn?(
    cid: string,
    role: "user" | "assistant",
    text: string,
    meta?: VoiceTurnMeta,
  ): Promise<boolean | void>;
  recordVoiceContext?(cid: string, summary: string): Promise<boolean | void>;
  recordEvent(event: string, fields?: Record<string, unknown>): void;
  statusIntervalMs?: number;
}

interface PendingToolCall {
  id?: string;
  name: string;
  targetCid: string;
}

interface CrossAgentWatch {
  cid: string;
  title: string;
  lastSeenEntryId: number;
  runningSince: number | null;
  lastWorkingSentAt: number;
  unsubscribe: (() => void) | null;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  checkInFlight: boolean;
  checkDirty: boolean;
  lastWakeAt: number;
}

interface VoiceSession {
  ws: ServerWebSocket<VoiceSocketData>;
  connection: VoiceBackendConnection | null;
  providerId: string | null;
  providerModel: string;
  cid: string;
  voice: string;
  thinkingLevel: VoiceThinkingLevel;
  ready: boolean;
  closed: boolean;
  turnSeq: number;
  currentTurnId: string | null;
  liveUserBuffer: string;
  liveAssistantBuffer: string;
  liveAssistantNeedsSpace: boolean;
  pendingContextLines: string[];
  pendingToolCalls: PendingToolCall[];
  persistChain: Promise<void>;
  lastSeenEntryId: number;
  runningSince: number | null;
  wasRunning: boolean;
  lastWorkingSentAt: number;
  lastWakeAt: number;
  checkInFlight: boolean;
  checkDirty: boolean;
  statusTimer: ReturnType<typeof setTimeout> | null;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  unsubscribeView: (() => void) | null;
  watches: Map<string, CrossAgentWatch>;
  pendingAudio: string[];
}

function takePendingToolCalls(
  session: VoiceSession,
  targetCid: string,
): PendingToolCall[] {
  const matched: PendingToolCall[] = [];
  const remaining: PendingToolCall[] = [];
  for (const entry of session.pendingToolCalls) {
    if (entry.targetCid === targetCid) matched.push(entry);
    else remaining.push(entry);
  }
  session.pendingToolCalls = remaining;
  return matched;
}

function maxEntryId(messages: readonly VoiceMessageSnippet[]): number {
  let max = 0;
  for (const m of messages) {
    if (Number.isFinite(m.id) && m.id > max) max = m.id;
  }
  return max;
}

function sendClient(ws: ServerWebSocket<VoiceSocketData>, msg: unknown): void {
  try {
    ws.send(JSON.stringify(msg));
  } catch {}
}

export function createVoiceSessionManager(
  resolveProvider: (
    requestedId?: string | null,
  ) => Promise<VoiceProvider | null>,
  lookupProvider: (id?: string) => VoiceProvider | undefined,
  deps: VoiceSessionDeps,
) {
  const sessions = new Map<ServerWebSocket<VoiceSocketData>, VoiceSession>();
  const statusInterval = deps.statusIntervalMs ?? STATUS_TIMER_MS;

  const clearTimers = (session: VoiceSession) => {
    if (session.statusTimer) {
      clearTimeout(session.statusTimer);
      session.statusTimer = null;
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

  const detachCrossWatch = (session: VoiceSession, cid: string) => {
    const watch = session.watches.get(cid);
    if (!watch) return;
    session.watches.delete(cid);
    if (watch.wakeTimer) {
      clearTimeout(watch.wakeTimer);
      watch.wakeTimer = null;
    }
    if (watch.pollTimer) {
      clearTimeout(watch.pollTimer);
      watch.pollTimer = null;
    }
    if (watch.unsubscribe) {
      try {
        watch.unsubscribe();
      } catch {}
      watch.unsubscribe = null;
    }
  };

  const detachAllCrossWatches = (session: VoiceSession) => {
    for (const cid of Array.from(session.watches.keys())) {
      detachCrossWatch(session, cid);
    }
  };

  const ensureTurnId = (session: VoiceSession): string => {
    if (!session.currentTurnId) {
      session.turnSeq += 1;
      session.currentTurnId = `vt-${session.turnSeq}`;
    }
    return session.currentTurnId;
  };

  const flushVoiceContext = async (
    session: VoiceSession,
    targetCid = session.cid,
  ): Promise<void> => {
    const lines = session.pendingContextLines.splice(0);
    if (!lines.length || !targetCid || !deps.recordVoiceContext) return;
    const summary = [
      "[Voice conversation transcript — context only; reply in normal text mode]",
      ...lines,
    ].join("\n");
    const recordCtx = deps.recordVoiceContext;
    const job = session.persistChain.then(async () => {
      await recordCtx(targetCid, summary).catch(() => {});
      deps.recordEvent("voice_context_flushed", {
        cid: targetCid,
        lines: lines.length,
        chars: summary.length,
      });
    });
    session.persistChain = job.catch(() => {});
    await job;
  };

  const pushContextLine = (session: VoiceSession, line: string): void => {
    session.pendingContextLines.push(line);
    if (session.pendingContextLines.length > 40) {
      session.pendingContextLines.splice(
        0,
        session.pendingContextLines.length - 40,
      );
    }
  };

  const persistLiveUserOnly = async (
    session: VoiceSession,
    targetCid = session.cid,
  ): Promise<void> => {
    const rawUser = session.liveUserBuffer;
    const turnId = session.currentTurnId ?? undefined;
    session.liveUserBuffer = "";

    if (!targetCid || !deps.recordVoiceTurn) return;
    const userText = rawUser.replace(/\s+/g, " ").trim();
    if (userText.length < 2) return;

    if (targetCid === session.cid) {
      pushContextLine(session, `User: ${userText}`);
    }

    const meta: VoiceTurnMeta = {
      provider: "voice",
      model: session.providerModel,
      ...(turnId ? { turnId } : {}),
    };
    const record = deps.recordVoiceTurn;
    const job = session.persistChain.then(async () => {
      await record(targetCid, "user", userText, meta).catch(() => {});
      deps.recordEvent("voice_turn_recorded", {
        cid: targetCid,
        role: "user",
        chars: userText.length,
      });
    });
    session.persistChain = job.catch(() => {});
    await job;
  };

  const persistLiveTurn = async (
    session: VoiceSession,
    targetCid = session.cid,
  ): Promise<void> => {
    const rawUser = session.liveUserBuffer;
    const rawAssistant = session.liveAssistantBuffer;
    const turnId = session.currentTurnId ?? undefined;

    session.liveUserBuffer = "";
    session.liveAssistantBuffer = "";
    session.liveAssistantNeedsSpace = false;
    session.currentTurnId = null;

    if (!targetCid || !deps.recordVoiceTurn) return;

    const userText = rawUser.replace(/\s+/g, " ").trim();
    const assistantText = rawAssistant.replace(/\s+/g, " ").trim();
    const persistUser = userText.length >= 2 ? userText : null;
    const persistAssistant = assistantText.length >= 2 ? assistantText : null;
    if (!persistUser && !persistAssistant) return;

    if (targetCid === session.cid) {
      if (persistUser) pushContextLine(session, `User: ${persistUser}`);
      if (persistAssistant)
        pushContextLine(session, `Voice: ${persistAssistant}`);
    }

    const meta: VoiceTurnMeta = {
      provider: "voice",
      model: session.providerModel,
      ...(turnId ? { turnId } : {}),
    };
    const record = deps.recordVoiceTurn;
    const job = session.persistChain.then(async () => {
      if (persistUser) {
        await record(targetCid, "user", persistUser, meta).catch(() => {});
        deps.recordEvent("voice_turn_recorded", {
          cid: targetCid,
          role: "user",
          chars: persistUser.length,
        });
      }
      if (persistAssistant) {
        await record(targetCid, "assistant", persistAssistant, meta).catch(
          () => {},
        );
        deps.recordEvent("voice_turn_recorded", {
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
    const closingCid = session.cid;
    if (session.liveUserBuffer || session.liveAssistantBuffer) {
      void persistLiveTurn(session, closingCid);
    }
    if (session.pendingContextLines.length > 0) {
      void flushVoiceContext(session, closingCid);
    }
    session.closed = true;
    session.ready = false;
    session.pendingAudio.length = 0;
    session.pendingToolCalls.length = 0;
    clearTimers(session);
    detachSubscription(session);
    detachAllCrossWatches(session);
    if (session.connection) {
      const conn = session.connection;
      session.connection = null;
      try {
        conn.close(reason);
      } catch {}
    }
  };

  // Lightweight status timer ONLY while the coding worker is actively running
  // so elapsed seconds and activity stay current in the bar. Zero timer when idle.
  const scheduleStatusTick = (session: VoiceSession) => {
    if (session.closed || !session.ready || !session.wasRunning) return;
    if (session.statusTimer) clearTimeout(session.statusTimer);
    session.statusTimer = setTimeout(() => {
      session.statusTimer = null;
      void runCheck(session);
    }, statusInterval);
  };

  const checkAgentOnce = async (session: VoiceSession): Promise<void> => {
    const cid = session.cid;
    if (!cid || session.closed || !session.ready) return;

    const live = deps.liveState
      ? await deps.liveState(cid).catch(() => null)
      : null;
    if (session.closed || session.cid !== cid) return;

    let status: string;
    let activity: string | null = null;

    if (live) {
      status = live.status;
      activity = live.activity ?? null;
    } else {
      const current = await deps.getAgent(cid).catch(() => null);
      if (!current || session.closed || session.cid !== cid) return;
      status = current.status;
      activity = current.activity ?? null;
    }

    if (status === "running") {
      const now = Date.now();
      if (!session.wasRunning) {
        session.wasRunning = true;
        session.runningSince = now;
        session.lastWorkingSentAt = 0;
      }
      if (now - session.lastWorkingSentAt >= statusInterval) {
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
      scheduleStatusTick(session);
      return;
    }

    session.wasRunning = false;
    session.runningSince = null;
    if (session.statusTimer) {
      clearTimeout(session.statusTimer);
      session.statusTimer = null;
    }
    if (session.watches.size === 0) {
      sendClient(session.ws, { type: "working_done" });
    }

    const msgs = await deps
      .recentMessages(cid, POLL_RECENT_MESSAGES)
      .catch(() => []);
    if (session.closed || session.cid !== cid) return;

    const fresh = msgs.filter((m) => m.id > session.lastSeenEntryId);
    if (fresh.length === 0) return;

    session.lastSeenEntryId = Math.max(
      session.lastSeenEntryId,
      maxEntryId(fresh),
    );
    const reply = [...fresh]
      .reverse()
      .find((m) => m.role === "assistant" && !m.fromVoice && m.text.trim());
    if (!reply) return;

    const summary = trimSnippet(reply.text, MAX_SPEAK_CHARS);
    if (!summary) return;
    const shortUpdate = isShortAgentUpdate(reply.text);
    const pending = takePendingToolCalls(session, cid);
    if (pending.length > 0) {
      deps.recordEvent("voice_speak", {
        cid: session.cid,
        kind: shortUpdate ? "tool_result_short" : "tool_result",
        chars: summary.length,
      });
      session.connection?.sendToolResponses(
        pending.map((p) => ({
          id: p.id,
          name: p.name,
          response: { ok: true, short: shortUpdate, result: summary },
        })),
      );
      return;
    }
    deps.recordEvent("voice_speak", {
      cid: session.cid,
      kind: shortUpdate ? "agent_update_short" : "agent_update",
      chars: summary.length,
    });
    session.connection?.sendText(
      shortUpdate
        ? `[AGENT_UPDATE_SHORT] Your background work finished with a short result (speak it directly in first person): ${summary}`
        : `[AGENT_UPDATE] Your background work finished with a detailed result (give a crisp 1-2 sentence first-person spoken summary; full details are folded in the thread): ${summary}`,
    );
  };

  const runCheck = async (session: VoiceSession): Promise<void> => {
    if (session.closed || !session.ready || !session.cid) return;
    if (session.checkInFlight) {
      session.checkDirty = true;
      return;
    }
    session.checkInFlight = true;
    try {
      do {
        session.checkDirty = false;
        if (session.closed || !session.ready || !session.cid) break;
        await checkAgentOnce(session);
      } while (session.checkDirty && !session.closed && session.ready);
    } catch {
    } finally {
      session.checkInFlight = false;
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

  const checkCrossWatchOnce = async (
    session: VoiceSession,
    watch: CrossAgentWatch,
  ): Promise<void> => {
    if (session.closed || !session.ready || !session.watches.has(watch.cid)) {
      return;
    }
    const cid = watch.cid;
    const live = deps.liveState
      ? await deps.liveState(cid).catch(() => null)
      : null;
    if (session.closed || !session.watches.has(cid)) return;

    let status: string;
    let activity: string | null = null;
    if (live) {
      status = live.status;
      activity = live.activity ?? null;
    } else {
      const current = await deps.getAgent(cid).catch(() => null);
      if (!current || session.closed || !session.watches.has(cid)) return;
      status = current.status;
      activity = current.activity ?? null;
    }

    if (status === "running") {
      const now = Date.now();
      if (watch.runningSince === null) watch.runningSince = now;
      if (now - watch.lastWorkingSentAt >= statusInterval) {
        watch.lastWorkingSentAt = now;
        const elapsedSec = Math.floor((now - watch.runningSince) / 1000);
        sendClient(session.ws, {
          type: "working",
          elapsedSec,
          activity,
          agent: watch.title,
        });
      }
      if (watch.pollTimer) clearTimeout(watch.pollTimer);
      watch.pollTimer = setTimeout(() => {
        watch.pollTimer = null;
        void runCrossWatchCheck(session, watch);
      }, statusInterval);
      return;
    }

    const msgs = await deps
      .recentMessages(cid, POLL_RECENT_MESSAGES)
      .catch(() => []);
    if (session.closed || !session.watches.has(cid)) return;

    const fresh = msgs.filter((m) => m.id > watch.lastSeenEntryId);
    const reply = [...fresh]
      .reverse()
      .find((m) => m.role === "assistant" && !m.fromVoice && m.text.trim());
    if (!reply) {
      // Agent may not have started its run yet; re-poll briefly while subscribed.
      if (!watch.pollTimer) {
        watch.pollTimer = setTimeout(() => {
          watch.pollTimer = null;
          void runCrossWatchCheck(session, watch);
        }, statusInterval);
      }
      return;
    }

    watch.lastSeenEntryId = Math.max(watch.lastSeenEntryId, maxEntryId(fresh));
    detachCrossWatch(session, cid);
    if (!session.wasRunning && session.watches.size === 0) {
      sendClient(session.ws, { type: "working_done" });
    }

    const summary = trimSnippet(reply.text, MAX_SPEAK_CHARS);
    if (!summary) return;
    const shortUpdate = isShortAgentUpdate(reply.text);
    const pending = takePendingToolCalls(session, cid);
    if (pending.length > 0) {
      deps.recordEvent("voice_speak", {
        cid,
        kind: shortUpdate ? "tool_result_short" : "tool_result",
        chars: summary.length,
      });
      session.connection?.sendToolResponses(
        pending.map((p) => ({
          id: p.id,
          name: p.name,
          response: {
            ok: true,
            agent_id: cid,
            agent_title: watch.title,
            short: shortUpdate,
            result: summary,
          },
        })),
      );
      return;
    }
    deps.recordEvent("voice_speak", {
      cid,
      kind: shortUpdate ? "agent_update_short" : "agent_update",
      chars: summary.length,
    });
    session.connection?.sendText(
      shortUpdate
        ? `[AGENT_UPDATE_SHORT] Background work in "${watch.title}" finished with a short result (speak it directly in first person): ${summary}`
        : `[AGENT_UPDATE] Background work in "${watch.title}" finished (give a crisp 1-2 sentence spoken summary): ${summary}`,
    );
  };

  const runCrossWatchCheck = async (
    session: VoiceSession,
    watch: CrossAgentWatch,
  ): Promise<void> => {
    if (session.closed || !session.ready || !session.watches.has(watch.cid)) {
      return;
    }
    if (watch.checkInFlight) {
      watch.checkDirty = true;
      return;
    }
    watch.checkInFlight = true;
    try {
      do {
        watch.checkDirty = false;
        if (session.closed || !session.ready || !session.watches.has(watch.cid))
          break;
        await checkCrossWatchOnce(session, watch);
      } while (
        watch.checkDirty &&
        !session.closed &&
        session.ready &&
        session.watches.has(watch.cid)
      );
    } catch {
    } finally {
      watch.checkInFlight = false;
    }
  };

  const startCrossWatch = (
    session: VoiceSession,
    cid: string,
    title: string,
    lastSeenEntryId: number,
  ) => {
    detachCrossWatch(session, cid);
    const watch: CrossAgentWatch = {
      cid,
      title,
      lastSeenEntryId,
      runningSince: null,
      lastWorkingSentAt: 0,
      unsubscribe: null,
      wakeTimer: null,
      pollTimer: null,
      checkInFlight: false,
      checkDirty: false,
      lastWakeAt: 0,
    };
    session.watches.set(cid, watch);
    if (deps.subscribe) {
      watch.unsubscribe = deps.subscribe(cid, () => {
        if (session.closed || !session.ready || !session.watches.has(cid))
          return;
        const now = Date.now();
        const elapsed = now - watch.lastWakeAt;
        if (elapsed >= SUBSCRIBE_COALESCE_MS) {
          watch.lastWakeAt = now;
          if (watch.wakeTimer) {
            clearTimeout(watch.wakeTimer);
            watch.wakeTimer = null;
          }
          void runCrossWatchCheck(session, watch);
          return;
        }
        if (!watch.wakeTimer) {
          watch.wakeTimer = setTimeout(() => {
            watch.wakeTimer = null;
            watch.lastWakeAt = Date.now();
            void runCrossWatchCheck(session, watch);
          }, SUBSCRIBE_COALESCE_MS - elapsed);
        }
      });
    }
    void runCrossWatchCheck(session, watch);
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
      deps.recordEvent("voice_tool", { cid: session.cid, tool: name });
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
          if (targetCid === session.cid && session.liveUserBuffer.trim()) {
            await persistLiveUserOnly(session, targetCid);
          }
          if (targetCid === session.cid && session.pendingContextLines.length) {
            await flushVoiceContext(session, targetCid);
          }
          const subscribe =
            typeof args.subscribe === "boolean"
              ? args.subscribe
              : targetCid === session.cid;
          const isCrossAgent = targetCid !== session.cid;
          const baselineEntryId =
            subscribe && isCrossAgent
              ? maxEntryId(
                  await deps
                    .recentMessages(targetCid, POLL_RECENT_MESSAGES)
                    .catch(() => []),
                )
              : 0;
          const deferResponse =
            subscribe && session.thinkingLevel !== "minimal";
          const pendingEntry: PendingToolCall | null = deferResponse
            ? { id: call.id, name, targetCid }
            : null;
          if (pendingEntry) session.pendingToolCalls.push(pendingEntry);
          try {
            await deps.deliver(targetCid, `${VOICE_WORK_PREFIX}${message}`);
          } catch (err) {
            if (pendingEntry) {
              const idx = session.pendingToolCalls.indexOf(pendingEntry);
              if (idx >= 0) session.pendingToolCalls.splice(idx, 1);
            }
            throw err;
          }
          deps.recordEvent("voice_sent", {
            cid: targetCid,
            chars: message.length,
            subscribed: subscribe,
          });
          const info = await deps.getAgent(targetCid).catch(() => null);
          const agentTitle = info?.title || targetCid;
          sendClient(session.ws, {
            type: "sent",
            agent: agentTitle,
            message: trimSnippet(message, 140),
          });
          if (subscribe) {
            if (isCrossAgent) {
              startCrossWatch(session, targetCid, agentTitle, baselineEntryId);
            } else {
              void runCheck(session);
            }
          }
          if (!deferResponse) {
            responses.push({
              id: call.id,
              name,
              response: {
                ok: true,
                agent_id: targetCid,
                agent_title: agentTitle,
                sent: true,
                subscribed: subscribe,
                ...(subscribe ? { queued: true } : {}),
              },
            });
          }
        } else if (name === "search_agents") {
          const query = typeof args.query === "string" ? args.query.trim() : "";
          const limit = Math.max(1, Math.min(12, Number(args.limit) || 8));
          if (!query) {
            responses.push({
              id: call.id,
              name,
              response: { ok: false, error: "query is required" },
            });
            continue;
          }
          let matches: VoiceAgentSearchHit[] = [];
          if (deps.searchAgents) {
            matches = await deps.searchAgents(query, limit).catch(() => []);
          } else {
            const q = query.toLowerCase();
            matches = deps
              .listAgents()
              .filter(
                (a) =>
                  a.title.toLowerCase().includes(q) ||
                  a.id.toLowerCase().includes(q) ||
                  (a.cwd?.toLowerCase().includes(q) ?? false),
              )
              .slice(0, limit)
              .map((a) => ({
                id: a.id,
                title: a.title || a.id,
                status: a.status,
                snippet: a.cwd || a.title || a.id,
              }));
          }
          responses.push({
            id: call.id,
            name,
            response: {
              ok: true,
              query,
              matches,
            },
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
        } else if (name === "request_confirmation") {
          const prompt =
            typeof args.prompt === "string" ? args.prompt.trim() : "";
          sendClient(session.ws, {
            type: "confirm_request",
            prompt,
          });
          deps.recordEvent("voice_confirm_request", {
            cid: session.cid,
            prompt: prompt.slice(0, 120),
          });
          responses.push({
            id: call.id,
            name,
            response: {
              ok: true,
              awaiting_headset: true,
              prompt,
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
        const agentTitle = agent?.title || session.cid || null;
        deps.recordEvent("voice_ready", {
          cid: session.cid,
          provider: provider.capabilities.id,
          voice: session.voice,
          thinking: session.thinkingLevel,
          agentTitle,
        });
        sendClient(session.ws, {
          type: "state",
          state: "ready",
          provider: provider.capabilities.id,
          thinking: session.thinkingLevel,
          agentTitle,
        });
        for (const chunk of session.pendingAudio.splice(0)) {
          session.connection?.sendAudio(chunk);
        }
        attachSubscription(session);
        void runCheck(session);
        return;
      }

      case "thinking": {
        sendClient(session.ws, {
          type: "state",
          state: "tool",
          detail: "thinking",
        });
        return;
      }

      case "toolCalls": {
        if (ev.calls.length > 0) void handleLiveToolCalls(session, ev.calls);
        return;
      }

      case "goAway": {
        deps.recordEvent("voice_upstream_close", {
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
        const turnId = session.currentTurnId;
        void persistLiveTurn(session).finally(() => {
          if (!session.closed) {
            sendClient(session.ws, {
              type: "interrupted",
              ...(turnId ? { turnId } : {}),
            });
          }
        });
        return;
      }

      case "transcript": {
        const turnId = ensureTurnId(session);
        if (ev.role === "user") {
          session.liveUserBuffer += ev.text;
          sendClient(session.ws, {
            type: "transcript",
            role: "user",
            text: ev.text,
            turnId,
          });
          return;
        }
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
        sendClient(session.ws, {
          type: "transcript",
          role: "assistant",
          text: ev.text,
          turnId,
        });
        return;
      }

      case "audio": {
        sendClient(session.ws, {
          type: "audio",
          data: ev.data,
          sampleRate: ev.sampleRate,
          mimeType: `audio/pcm;rate=${ev.sampleRate}`,
        });
        return;
      }

      case "turnComplete": {
        const turnId = session.currentTurnId;
        const persistMidWaitTurn =
          ev.idle === false &&
          session.pendingToolCalls.length > 0 &&
          Boolean(
            session.liveUserBuffer.trim() || session.liveAssistantBuffer.trim(),
          );
        if (ev.idle === false && !persistMidWaitTurn) {
          session.liveAssistantNeedsSpace = true;
          sendClient(session.ws, {
            type: "turnComplete",
            idle: false,
            ...(turnId ? { turnId } : {}),
          });
        } else {
          void persistLiveTurn(session).finally(() => {
            if (!session.closed) {
              sendClient(session.ws, {
                type: "turnComplete",
                idle: true,
                ...(turnId ? { turnId } : {}),
              });
            }
          });
        }
        return;
      }

      case "error": {
        deps.recordEvent("voice_upstream_error", {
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
        deps.recordEvent("voice_upstream_close", {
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
      deps.recordEvent("voice_upstream_error", {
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
    session.providerModel = provider.capabilities.model;

    const [agent, recent, wsContext] = session.cid
      ? await Promise.all([
          deps.getAgent(session.cid).catch(() => null),
          deps
            .recentMessages(session.cid, LIVE_CONNECT_MESSAGES)
            .catch(() => []),
          deps.workspaceContext
            ? deps.workspaceContext(session.cid).catch(() => null)
            : Promise.resolve(null),
        ])
      : [null, [], null];
    if (session.closed) return;

    session.lastSeenEntryId = maxEntryId(recent);
    const systemInstruction = buildLiveSystemInstruction(
      agent,
      recent,
      deps.listAgents(),
      wsContext,
    );

    const queuedEvents: VoiceBackendEvent[] = [];
    let attached = false;
    let connection: VoiceBackendConnection;
    try {
      connection = await provider.connect(
        {
          voice: session.voice,
          systemInstruction,
          tools: LIVE_TOOL_DECLARATIONS,
          thinkingLevel: session.thinkingLevel,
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
      deps.recordEvent("voice_upstream_error", {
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

  const websocket = {
    open(ws: ServerWebSocket<VoiceSocketData>) {
      const initialProvider = lookupProvider(ws.data.provider);
      const thinkingLevel: VoiceThinkingLevel =
        ws.data.thinking && VOICE_THINKING_LEVELS.includes(ws.data.thinking)
          ? ws.data.thinking
          : (initialProvider?.capabilities.defaultThinkingLevel ??
            DEFAULT_LIVE_THINKING_LEVEL);
      const session: VoiceSession = {
        ws,
        connection: null,
        providerId: ws.data.provider ?? null,
        providerModel: initialProvider?.capabilities.model ?? "voice",
        cid: ws.data.cid,
        voice:
          ws.data.voice || initialProvider?.capabilities.defaultVoice || "",
        thinkingLevel,
        ready: false,
        closed: false,
        turnSeq: 0,
        currentTurnId: null,
        liveUserBuffer: "",
        liveAssistantBuffer: "",
        liveAssistantNeedsSpace: false,
        pendingContextLines: [],
        pendingToolCalls: [],
        persistChain: Promise.resolve(),
        lastSeenEntryId: 0,
        runningSince: null,
        wasRunning: false,
        lastWorkingSentAt: 0,
        lastWakeAt: 0,
        checkInFlight: false,
        checkDirty: false,
        statusTimer: null,
        wakeTimer: null,
        unsubscribeView: null,
        watches: new Map(),
        pendingAudio: [],
      };
      sessions.set(ws, session);
      deps.recordEvent("voice_open", {
        cid: session.cid,
        voice: session.voice,
        thinking: session.thinkingLevel,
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
      } else if (msg.type === "interrupt") {
        if (!session.ready) return;
        session.connection?.cancelResponse?.();
        if (session.liveUserBuffer || session.liveAssistantBuffer) {
          void persistLiveTurn(session);
        }
      } else if (
        msg.type === "signal" &&
        (msg.action === "confirm" || msg.action === "cancel")
      ) {
        if (!session.ready) return;
        deps.recordEvent("voice_signal", {
          cid: session.cid,
          action: msg.action,
        });
        if (msg.action === "cancel") {
          session.connection?.cancelResponse?.();
          session.connection?.sendText(
            "[HEADSET_SIGNAL] The operator cancelled via headset double-tap. Do not proceed and acknowledge briefly.",
          );
        } else {
          session.connection?.sendText(
            "[HEADSET_SIGNAL] The operator confirmed via headset button press. Proceed now.",
          );
        }
      } else if (msg.type === "client_event" && typeof msg.event === "string") {
        const name = msg.event.trim().slice(0, 64);
        if (!name) return;
        const safeDetail: Record<string, string | number | boolean> = {};
        if (
          msg.detail &&
          typeof msg.detail === "object" &&
          !Array.isArray(msg.detail)
        ) {
          for (const [k, v] of Object.entries(
            msg.detail as Record<string, unknown>,
          ).slice(0, 8)) {
            if (typeof v === "string")
              safeDetail[k.slice(0, 32)] = v.slice(0, 120);
            else if (typeof v === "number" || typeof v === "boolean")
              safeDetail[k.slice(0, 32)] = v;
          }
        }
        deps.recordEvent("voice_client_event", {
          cid: session.cid,
          name,
          ...safeDetail,
        });
      } else if (msg.type === "speak" && typeof msg.text === "string") {
        if (!session.ready) return;
        const clean = trimSnippet(msg.text, MAX_SPEAK_CHARS);
        if (clean) {
          deps.recordEvent("voice_speak", {
            cid: session.cid,
            kind: "manual",
            chars: clean.length,
          });
          session.connection?.sendText(clean);
        }
      } else if (msg.type === "switch" && typeof msg.cid === "string") {
        const prevCid = session.cid;
        const nextCid = msg.cid.trim();
        if (nextCid === prevCid) return;
        if (session.liveUserBuffer || session.liveAssistantBuffer) {
          void persistLiveTurn(session, prevCid);
        }
        if (session.pendingContextLines.length > 0) {
          void flushVoiceContext(session, prevCid);
        }
        const prevPending = prevCid
          ? takePendingToolCalls(session, prevCid)
          : [];
        if (prevPending.length > 0 && session.ready) {
          session.connection?.sendToolResponses(
            prevPending.map((p) => ({
              id: p.id,
              name: p.name,
              response: {
                ok: true,
                switched: true,
                note: "Operator switched workspaces while background work continues.",
              },
            })),
          );
        }
        clearTimers(session);
        detachCrossWatch(session, nextCid);
        session.wasRunning = false;
        session.runningSince = null;
        session.lastWorkingSentAt = 0;
        session.lastSeenEntryId = 0;
        session.cid = nextCid;
        deps.recordEvent("voice_switch", { from: prevCid, to: nextCid });
        attachSubscription(session);
        if (!nextCid) {
          sendClient(session.ws, { type: "switched", cid: "", title: "" });
          return;
        }
        void Promise.all([
          deps.getAgent(nextCid).catch(() => null),
          deps.recentMessages(nextCid, LIVE_SWITCH_MESSAGES).catch(() => []),
          deps.workspaceContext
            ? deps.workspaceContext(nextCid).catch(() => null)
            : Promise.resolve(null),
        ]).then(([info, msgs, wsContext]) => {
          if (session.closed || session.cid !== nextCid) return;
          const title = info?.title || nextCid;
          session.lastSeenEntryId = maxEntryId(msgs);
          sendClient(session.ws, { type: "switched", cid: nextCid, title });
          if (session.ready) {
            const note = buildLiveContextSwitchNote(
              info,
              nextCid,
              msgs,
              deps.listAgents(),
              wsContext,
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
        deps.recordEvent("voice_client_close", {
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

  return { websocket, close };
}
