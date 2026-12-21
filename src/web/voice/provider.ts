// Provider-agnostic contract for real-time Live voice backends (Gemini Live,
// OpenAI Realtime, etc.). Keeps wire protocols isolated from HTTP/WebSocket
// routing, session state, and agent bridging.

export const VOICE_THINKING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
] as const;
export type VoiceThinkingLevel = (typeof VOICE_THINKING_LEVELS)[number];
export const DEFAULT_LIVE_THINKING_LEVEL: VoiceThinkingLevel = "low";

export interface VoiceProviderCapabilities {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly voices: readonly string[];
  readonly defaultVoice: string;
  readonly inputSampleRate: number;
  readonly outputSampleRate: number;
  readonly thinkingLevels?: readonly VoiceThinkingLevel[];
  readonly defaultThinkingLevel?: VoiceThinkingLevel;
}

export interface VoiceToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface VoiceToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface VoiceToolResponse {
  id?: string;
  name: string;
  response: Record<string, unknown>;
}

export interface VoiceConnectOptions {
  voice: string;
  systemInstruction: string;
  tools?: readonly VoiceToolDeclaration[];
  thinkingLevel?: VoiceThinkingLevel;
  transcriptionPrompt?: string;
}

export type VoiceBackendEvent =
  | { readonly type: "ready" }
  | { readonly type: "thinking" }
  | {
      readonly type: "audio";
      readonly data: string;
      readonly sampleRate: number;
    }
  | {
      readonly type: "transcript";
      readonly role: "user" | "assistant";
      readonly text: string;
    }
  | { readonly type: "interrupted" }
  | { readonly type: "turnComplete"; readonly idle?: boolean }
  | { readonly type: "toolCalls"; readonly calls: readonly VoiceToolCall[] }
  | { readonly type: "goAway"; readonly detail: string }
  | {
      readonly type: "error";
      readonly detail: string;
      readonly recoverable: boolean;
    }
  | { readonly type: "close"; readonly code: number; readonly reason: string };

export interface VoiceBackendConnection {
  sendAudio(base64Pcm: string): void;
  sendText(text: string): void;
  sendToolResponses(responses: VoiceToolResponse[]): void;
  cancelResponse?(): void;
  close(reason?: string): void;
}

export interface VoiceProvider {
  readonly capabilities: VoiceProviderCapabilities;
  isAvailable(): Promise<boolean>;
  connect(
    options: VoiceConnectOptions,
    onEvent: (ev: VoiceBackendEvent) => void,
  ): Promise<VoiceBackendConnection>;
}

export class VoiceConnectError extends Error {
  readonly recoverable: boolean;

  constructor(message: string, recoverable = false) {
    super(message);
    this.name = "VoiceConnectError";
    this.recoverable = recoverable;
  }
}
