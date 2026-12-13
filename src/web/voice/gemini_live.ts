// Gemini Live (BidiGenerateContent) adapter implementing VoiceProvider.
// Owns the Gemini-specific WebSocket URL, setup payload, thinking config,
// audio framing, and toolCall/toolResponse wire translation.

import {
  DEFAULT_LIVE_THINKING_LEVEL,
  VOICE_THINKING_LEVELS,
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
  type VoiceConnectOptions,
  type VoiceProvider,
  type VoiceThinkingLevel,
  type VoiceToolCall,
  type VoiceToolResponse,
} from "./provider";

const GEMINI_LIVE_MODEL = "models/gemini-4-live";
const GEMINI_LIVE_MODEL_NAME = "gemini-4-live";
const GEMINI_LIVE_WS_BASE =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const DEFAULT_VOICE_NAME = "Aoede";
const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const PCM_RATE_RE = /rate=(\d+)/i;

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

export interface GeminiLiveProviderOptions {
  apiKey(): Promise<string | null>;
  upstreamUrl?: string;
}

function parseSampleRate(mimeType?: string): number {
  if (!mimeType) return OUTPUT_SAMPLE_RATE;
  const match = PCM_RATE_RE.exec(mimeType);
  if (!match) return OUTPUT_SAMPLE_RATE;
  const parsed = Number.parseInt(match[1]!, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : OUTPUT_SAMPLE_RATE;
}

export function createGeminiLiveProvider(
  options: GeminiLiveProviderOptions,
): VoiceProvider {
  return {
    capabilities: {
      id: "gemini-live",
      label: "Gemini Live",
      model: GEMINI_LIVE_MODEL_NAME,
      voices: GEMINI_VOICES,
      defaultVoice: DEFAULT_VOICE_NAME,
      inputSampleRate: INPUT_SAMPLE_RATE,
      outputSampleRate: OUTPUT_SAMPLE_RATE,
      thinkingLevels: VOICE_THINKING_LEVELS,
      defaultThinkingLevel: DEFAULT_LIVE_THINKING_LEVEL,
    },

    async isAvailable(): Promise<boolean> {
      return Boolean(await options.apiKey());
    },

    async connect(
      connectOpts: VoiceConnectOptions,
      onEvent: (ev: VoiceBackendEvent) => void,
    ): Promise<VoiceBackendConnection> {
      const key = await options.apiKey();
      if (!key) {
        throw new VoiceConnectError(
          "Gemini API key not configured in Settings → Providers.",
          false,
        );
      }

      const upstreamBase = options.upstreamUrl ?? GEMINI_LIVE_WS_BASE;
      const upstream = new WebSocket(
        `${upstreamBase}?key=${encodeURIComponent(key)}`,
      );
      let closed = false;
      let interactionInProgress = false;
      const thinkingLevel: VoiceThinkingLevel =
        connectOpts.thinkingLevel ?? DEFAULT_LIVE_THINKING_LEVEL;
      const nonBlockingTools = thinkingLevel !== "minimal";

      const sendJson = (payload: unknown): void => {
        if (closed || upstream.readyState !== WebSocket.OPEN) return;
        try {
          upstream.send(JSON.stringify(payload));
        } catch {}
      };

      upstream.addEventListener("open", () => {
        if (closed) {
          upstream.close(1000, "client closed");
          return;
        }
        const toolsPayload =
          connectOpts.tools && connectOpts.tools.length > 0
            ? {
                tools: [
                  {
                    functionDeclarations: connectOpts.tools.map((tool) => ({
                      name: tool.name,
                      description: tool.description,
                      parameters: tool.parameters,
                      ...(nonBlockingTools ? { behavior: "NON_BLOCKING" } : {}),
                    })),
                  },
                ],
              }
            : {};
        sendJson({
          setup: {
            model: GEMINI_LIVE_MODEL,
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                languageCode: "en-US",
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: connectOpts.voice },
                },
              },
              thinkingConfig: {
                thinkingLevel: thinkingLevel.toUpperCase(),
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            ...toolsPayload,
            systemInstruction: {
              parts: [{ text: connectOpts.systemInstruction }],
            },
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

        if (msg.setupComplete) {
          onEvent({ type: "ready" });
          return;
        }

        if (msg.toolCall) {
          const tc = msg.toolCall as {
            functionCalls?: Array<{
              id?: string;
              name?: string;
              args?: Record<string, unknown>;
            }>;
          };
          if (Array.isArray(tc.functionCalls) && tc.functionCalls.length > 0) {
            const calls: VoiceToolCall[] = [];
            for (const call of tc.functionCalls) {
              if (typeof call.name === "string" && call.name) {
                calls.push({
                  id: call.id,
                  name: call.name,
                  args: call.args ?? {},
                });
              }
            }
            if (calls.length > 0) {
              onEvent({ type: "toolCalls", calls });
            }
          }
          return;
        }

        if (msg.goAway) {
          onEvent({
            type: "goAway",
            detail: "Voice session limit reached — reconnecting…",
          });
          return;
        }

        const sc = msg.serverContent as
          | {
              interrupted?: boolean;
              turnComplete?: boolean;
              interactionStatus?: string;
              inputTranscription?: { text?: string };
              outputTranscription?: { text?: string };
              modelTurn?: {
                parts?: Array<{
                  thought?: boolean;
                  inlineData?: { mimeType?: string; data?: string };
                }>;
              };
            }
          | undefined;
        if (!sc) return;

        if (sc.interrupted) {
          interactionInProgress = false;
          onEvent({ type: "interrupted" });
        }

        if (sc.inputTranscription?.text) {
          onEvent({
            type: "transcript",
            role: "user",
            text: sc.inputTranscription.text,
          });
        }

        if (sc.outputTranscription?.text) {
          onEvent({
            type: "transcript",
            role: "assistant",
            text: sc.outputTranscription.text,
          });
        }

        let sawAudio = false;
        let sawThought = false;
        if (sc.modelTurn?.parts) {
          for (const part of sc.modelTurn.parts) {
            if (part.thought) sawThought = true;
            const data = part.inlineData?.data;
            if (data) {
              sawAudio = true;
              onEvent({
                type: "audio",
                data,
                sampleRate: parseSampleRate(part.inlineData?.mimeType),
              });
            }
          }
        }
        if (sawThought && !sawAudio) {
          onEvent({ type: "thinking" });
        }

        if (sc.interactionStatus === "IN_PROGRESS") {
          if (!interactionInProgress && !sawAudio) {
            onEvent({ type: "thinking" });
          }
          interactionInProgress = true;
        }
        if (sc.turnComplete) {
          const idle = sc.interactionStatus !== "IN_PROGRESS";
          if (idle) interactionInProgress = false;
          onEvent({ type: "turnComplete", idle });
        } else if (interactionInProgress && sc.interactionStatus === "IDLE") {
          interactionInProgress = false;
          onEvent({ type: "turnComplete", idle: true });
        }
      });

      upstream.addEventListener("error", () => {
        if (closed) return;
        onEvent({
          type: "error",
          detail: "Gemini Live connection error.",
          recoverable: true,
        });
      });

      upstream.addEventListener("close", (ev) => {
        if (closed) return;
        closed = true;
        onEvent({
          type: "close",
          code: ev.code,
          reason: ev.reason || "",
        });
      });

      return {
        sendAudio(base64Pcm: string): void {
          sendJson({
            realtimeInput: {
              audio: {
                data: base64Pcm,
                mimeType: `audio/pcm;rate=${INPUT_SAMPLE_RATE}`,
              },
            },
          });
        },

        sendText(text: string): void {
          sendJson({
            realtimeInput: { text },
          });
        },

        sendToolResponses(responses: VoiceToolResponse[]): void {
          sendJson({
            toolResponse: {
              functionResponses: responses.map((r) => ({
                ...(r.id !== undefined ? { id: r.id } : {}),
                name: r.name,
                response: r.response,
              })),
            },
          });
        },

        close(reason = "session closed"): void {
          if (closed) return;
          closed = true;
          try {
            if (
              upstream.readyState === WebSocket.OPEN ||
              upstream.readyState === WebSocket.CONNECTING
            ) {
              upstream.close(1000, reason);
            }
          } catch {}
        },
      };
    },
  };
}
