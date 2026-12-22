// Operator-only same-origin voice routes (/api/voice/status, /api/voice/ws).
// Handles auth, origin validation, query parsing, structured voice.jsonl
// logging, and delegates Live WebSocket sessions to session.ts.

import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { authMethod } from "../request";
import { HttpError, jsonResponse, type Exchange, type Router } from "../router";
import { createGeminiLiveProvider } from "./gemini_live";
import {
  DEFAULT_LIVE_THINKING_LEVEL,
  VOICE_THINKING_LEVELS,
  type VoiceProvider,
  type VoiceThinkingLevel,
} from "./provider";
import {
  createVoiceSessionManager,
  type VoiceSocketData,
  type VoiceTurnMeta,
} from "./session";
import type {
  VoiceAgentSearchHit,
  VoiceAgentSummary,
  VoiceLiveState,
  VoiceMessageSnippet,
  VoiceWorkspaceContext,
} from "./prompts";

export type { VoiceSocketData, VoiceTurnMeta } from "./session";

export interface VoiceRoutesDeps {
  providers?: readonly VoiceProvider[];
  apiKey?(): Promise<string | null>;
  upstreamUrl?: string;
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
  log?(event: string, fields?: Record<string, unknown>): void;
  logFile?: string;
  signal?: AbortSignal;
  statusIntervalMs?: number;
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

  const manager = createVoiceSessionManager(
    resolveProvider,
    (id) => (id ? providerById.get(id) : providers[0]),
    {
      listAgents: deps.listAgents,
      searchAgents: deps.searchAgents,
      getAgent: deps.getAgent,
      workspaceContext: deps.workspaceContext,
      recentMessages: deps.recentMessages,
      liveState: deps.liveState,
      subscribe: deps.subscribe,
      deliver: deps.deliver,
      recordVoiceTurn: deps.recordVoiceTurn,
      recordVoiceContext: deps.recordVoiceContext,
      recordEvent,
      statusIntervalMs: deps.statusIntervalMs,
    },
  );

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
      ...(requestedProvider || (chosen && chosen !== providers[0])
        ? { provider: chosen?.capabilities.id }
        : {}),
      ...(thinking ? { thinking } : {}),
    };
    if (!ex.upgrade(data))
      throw new HttpError(426, "WebSocket upgrade required");
    return new Response(null, { status: 101 });
  });

  deps.signal?.addEventListener("abort", () => void manager.close(), {
    once: true,
  });
  return { websocket: manager.websocket, close: manager.close };
}
