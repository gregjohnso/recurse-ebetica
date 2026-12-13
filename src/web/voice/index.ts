// Public barrel for the voice module: provider contract, adapters, helpers,
// and operator-only HTTP/WebSocket route registration.

export {
  VOICE_MODES,
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
  type VoiceConnectOptions,
  type VoiceMode,
  type VoiceProvider,
  type VoiceProviderCapabilities,
  type VoiceToolCall,
  type VoiceToolDeclaration,
  type VoiceToolResponse,
} from "./provider";

export {
  GEMINI_VOICES,
  createGeminiLiveProvider,
  type GeminiLiveProviderOptions,
} from "./gemini_live";

export {
  LIVE_TOOL_DECLARATIONS,
  MAX_SNIPPET_CHARS,
  MAX_SPEAK_CHARS,
  buildLiveSystemInstruction,
  buildRelaySystemInstruction,
  classifyLiveActivity,
  describeVoiceActivity,
  extractAssistantText,
  extractCompleteSentences,
  isSelfEcho,
  transcriptFlushDelayMs,
  trimSnippet,
  type VoiceAgentSummary,
  type VoiceLiveState,
  type VoiceMessageSnippet,
} from "./relay_helpers";

export {
  registerVoiceRoutes,
  type VoiceRoutesDeps,
  type VoiceSocketData,
} from "./routes";
