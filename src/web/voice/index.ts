// Public barrel for the voice module: provider contract, adapters, helpers,
// and operator-only HTTP/WebSocket route registration.

export {
  DEFAULT_LIVE_THINKING_LEVEL,
  VOICE_MODES,
  VOICE_THINKING_LEVELS,
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
  type VoiceConnectOptions,
  type VoiceMode,
  type VoiceProvider,
  type VoiceProviderCapabilities,
  type VoiceThinkingLevel,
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
  LIVE_CONNECT_MAX_CHARS,
  LIVE_CONNECT_MESSAGES,
  LIVE_SWITCH_MAX_CHARS,
  LIVE_SWITCH_MESSAGES,
  LIVE_TOOL_DECLARATIONS,
  MAX_SNIPPET_CHARS,
  MAX_SPEAK_CHARS,
  VOICE_WORK_PREFIX,
  buildLiveContextSwitchNote,
  buildLiveSystemInstruction,
  buildRelaySystemInstruction,
  classifyLiveActivity,
  describeVoiceActivity,
  extractAssistantText,
  extractCompleteSentences,
  formatLiveContextMessages,
  isSelfEcho,
  isShortAgentUpdate,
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
