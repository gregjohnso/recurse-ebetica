// OpenAI Realtime API provider implementing the VoiceProvider contract.
// Connects server-side to wss://api.openai.com/v1/realtime using the isolated
// voice-only OpenAI API key, streams 24 kHz PCM16 audio bidirectionally, and
// maps Realtime GA events to provider-agnostic VoiceBackendEvents.

import {
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
  type VoiceConnectOptions,
  type VoiceProvider,
  type VoiceProviderCapabilities,
  type VoiceToolCall,
  type VoiceToolDeclaration,
  type VoiceToolResponse,
} from "./provider";

export const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-realtime-2.1";
const DEFAULT_OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";
const DEFAULT_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";
const CONNECT_TIMEOUT_MS = 12_000;

export const OPENAI_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
] as const;

export interface OpenAIRealtimeProviderOptions {
  apiKey(): Promise<string | null>;
  model?: string;
  upstreamUrl?: string;
  transcriptionModel?: string;
  connectTimeoutMs?: number;
}

/** Normalize Gemini-style uppercase JSON Schema types (OBJECT/STRING/INTEGER) to standard lowercase. */
function normalizeSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeSchema);
  if (!node || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    out[k] =
      k === "type" && typeof v === "string"
        ? v.toLowerCase()
        : normalizeSchema(v);
  }
  return out;
}

function buildTools(tools?: readonly VoiceToolDeclaration[]) {
  if (!tools?.length) return [];
  return tools.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: normalizeSchema(t.parameters) as Record<string, unknown>,
  }));
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return {};
}

const BENIGN_REALTIME_ERROR_CODES = new Set([
  "response_cancel_not_active",
  "conversation_already_has_active_response",
]);

export function createOpenAIRealtimeProvider(
  options: OpenAIRealtimeProviderOptions,
): VoiceProvider {
  const model = options.model || DEFAULT_OPENAI_REALTIME_MODEL;
  const baseUrl = options.upstreamUrl || DEFAULT_OPENAI_REALTIME_URL;
  const transcriptionModel =
    options.transcriptionModel || DEFAULT_TRANSCRIPTION_MODEL;
  const connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS;

  const capabilities: VoiceProviderCapabilities = {
    id: "openai-realtime",
    label: "OpenAI Realtime",
    model,
    voices: OPENAI_VOICES,
    defaultVoice: "marin",
    inputSampleRate: 24_000,
    outputSampleRate: 24_000,
    thinkingLevels: [],
  };

  return {
    capabilities,

    async isAvailable(): Promise<boolean> {
      const key = await options.apiKey().catch(() => null);
      return Boolean(key && key.trim().length > 0);
    },

    async connect(
      connectOpts: VoiceConnectOptions,
      onEvent: (ev: VoiceBackendEvent) => void,
    ): Promise<VoiceBackendConnection> {
      const key = await options.apiKey();
      if (!key) {
        throw new VoiceConnectError(
          "No OpenAI voice API key configured.",
          false,
        );
      }

      const sep = baseUrl.includes("?") ? "&" : "?";
      const url = options.upstreamUrl
        ? baseUrl
        : `${baseUrl}${sep}model=${encodeURIComponent(model)}`;

      const upstream = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${key}`,
        },
      } as unknown as string[]);

      let closed = false;
      let sessionReady = false;
      let activeResponse = false;
      let pendingResponseCreate = false;

      const sendJson = (payload: Record<string, unknown>) => {
        if (closed || upstream.readyState !== WebSocket.OPEN) return;
        try {
          upstream.send(JSON.stringify(payload));
        } catch {}
      };

      const requestResponse = () => {
        if (closed || upstream.readyState !== WebSocket.OPEN) return;
        if (activeResponse) {
          pendingResponseCreate = true;
          return;
        }
        pendingResponseCreate = false;
        activeResponse = true;
        sendJson({ type: "response.create" });
      };

      const voice = (OPENAI_VOICES as readonly string[]).includes(
        connectOpts.voice,
      )
        ? connectOpts.voice
        : capabilities.defaultVoice;

      const tools = buildTools(connectOpts.tools);

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (err) reject(err);
          else resolve();
        };

        const timer = setTimeout(() => {
          closed = true;
          try {
            upstream.close(1000, "connect timeout");
          } catch {}
          finish(
            new VoiceConnectError(
              "Timed out connecting to OpenAI Realtime.",
              true,
            ),
          );
        }, connectTimeoutMs);

        upstream.addEventListener("open", () => {
          sendJson({
            type: "session.update",
            session: {
              type: "realtime",
              output_modalities: ["audio"],
              instructions: connectOpts.systemInstruction,
              audio: {
                input: {
                  format: { type: "audio/pcm", rate: 24_000 },
                  transcription: {
                    model: transcriptionModel,
                    language: "en",
                    ...(connectOpts.transcriptionPrompt
                      ? { prompt: connectOpts.transcriptionPrompt }
                      : {}),
                  },
                  turn_detection: {
                    type: "semantic_vad",
                    eagerness: "high",
                    create_response: true,
                    interrupt_response: true,
                  },
                },
                output: {
                  format: { type: "audio/pcm", rate: 24_000 },
                  voice,
                },
              },
              ...(tools.length > 0 ? { tools, tool_choice: "auto" } : {}),
            },
          });
        });

        upstream.addEventListener("message", async (event) => {
          if (closed) return;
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

          const type = typeof msg.type === "string" ? msg.type : "";
          if (!type) return;

          if (type === "session.updated") {
            if (!sessionReady) {
              sessionReady = true;
              finish();
              onEvent({ type: "ready" });
            }
            return;
          }

          if (type === "error") {
            const errObj =
              msg.error && typeof msg.error === "object"
                ? (msg.error as { message?: unknown; code?: unknown })
                : {};
            const code = typeof errObj.code === "string" ? errObj.code : "";
            const detail =
              typeof errObj.message === "string" && errObj.message
                ? errObj.message
                : "OpenAI Realtime error";
            if (!settled) {
              closed = true;
              try {
                upstream.close(1000, "setup failed");
              } catch {}
              finish(new VoiceConnectError(detail, false));
              return;
            }
            if (BENIGN_REALTIME_ERROR_CODES.has(code)) {
              if (code === "conversation_already_has_active_response") {
                activeResponse = true;
                pendingResponseCreate = true;
              }
              return;
            }
            onEvent({
              type: "error",
              detail,
              recoverable: true,
            });
            return;
          }

          if (type === "response.created") {
            activeResponse = true;
            return;
          }

          if (type === "input_audio_buffer.speech_started") {
            if (activeResponse) {
              pendingResponseCreate = false;
              sendJson({ type: "response.cancel" });
            }
            onEvent({ type: "interrupted" });
            return;
          }

          if (
            type === "response.output_audio.delta" ||
            type === "response.audio.delta"
          ) {
            if (typeof msg.delta === "string" && msg.delta) {
              onEvent({
                type: "audio",
                data: msg.delta,
                sampleRate: 24_000,
              });
            }
            return;
          }

          if (
            type === "response.output_audio_transcript.delta" ||
            type === "response.audio_transcript.delta"
          ) {
            if (typeof msg.delta === "string" && msg.delta) {
              onEvent({
                type: "transcript",
                role: "assistant",
                text: msg.delta,
              });
            }
            return;
          }

          if (
            type === "conversation.item.input_audio_transcription.completed"
          ) {
            if (typeof msg.transcript === "string" && msg.transcript.trim()) {
              onEvent({
                type: "transcript",
                role: "user",
                text: msg.transcript,
              });
            }
            return;
          }

          if (type === "response.function_call_arguments.done") {
            const name = typeof msg.name === "string" ? msg.name : "";
            if (name) {
              const call: VoiceToolCall = {
                id: typeof msg.call_id === "string" ? msg.call_id : undefined,
                name,
                args: parseArgs(msg.arguments),
              };
              onEvent({ type: "toolCalls", calls: [call] });
            }
            return;
          }

          if (type === "response.done") {
            activeResponse = false;
            const resp =
              msg.response && typeof msg.response === "object"
                ? (msg.response as { status?: unknown })
                : {};
            const cancelled = resp.status === "cancelled";
            if (!cancelled) {
              onEvent({ type: "turnComplete", idle: true });
            }
            if (pendingResponseCreate && !closed) {
              requestResponse();
            }
          }
        });

        upstream.addEventListener("error", () => {
          if (!settled) {
            finish(
              new VoiceConnectError(
                "Could not connect to OpenAI Realtime.",
                true,
              ),
            );
          } else if (!closed) {
            onEvent({
              type: "error",
              detail: "OpenAI Realtime WebSocket error",
              recoverable: true,
            });
          }
        });

        upstream.addEventListener("close", (event) => {
          const wasSettled = settled;
          closed = true;
          activeResponse = false;
          pendingResponseCreate = false;
          if (!wasSettled) {
            finish(
              new VoiceConnectError(
                `OpenAI Realtime closed during setup (code ${event.code}${event.reason ? `: ${event.reason}` : ""})`,
                event.code !== 1008 && event.code !== 1007,
              ),
            );
            return;
          }
          onEvent({
            type: "close",
            code: event.code,
            reason: event.reason || "",
          });
        });
      });

      return {
        sendAudio(base64Pcm: string) {
          sendJson({
            type: "input_audio_buffer.append",
            audio: base64Pcm,
          });
        },

        sendText(text: string) {
          sendJson({
            type: "conversation.item.create",
            item: {
              type: "message",
              role: "user",
              content: [{ type: "input_text", text }],
            },
          });
          requestResponse();
        },

        sendToolResponses(responses: VoiceToolResponse[]) {
          if (!responses.length) return;
          for (const r of responses) {
            sendJson({
              type: "conversation.item.create",
              item: {
                type: "function_call_output",
                call_id: r.id,
                output: JSON.stringify(r.response),
              },
            });
          }
          requestResponse();
        },

        cancelResponse() {
          pendingResponseCreate = false;
          if (activeResponse) {
            sendJson({ type: "response.cancel" });
          }
        },

        close(reason?: string) {
          if (closed) return;
          closed = true;
          activeResponse = false;
          pendingResponseCreate = false;
          try {
            upstream.close(1000, reason || "closed");
          } catch {}
        },
      };
    },
  };
}
