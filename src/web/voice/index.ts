// Public barrel for the Live voice module: provider contract, adapters,
// prompts/helpers, and operator-only HTTP/WebSocket route registration.

export {
  DEFAULT_LIVE_THINKING_LEVEL,
  VOICE_THINKING_LEVELS,
  VoiceConnectError,
  type VoiceBackendConnection,
  type VoiceBackendEvent,
  type VoiceConnectOptions,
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
  DEFAULT_OPENAI_REALTIME_MODEL,
  OPENAI_VOICES,
  createOpenAIRealtimeProvider,
  type OpenAIRealtimeProviderOptions,
} from "./openai_realtime";

export {
  LIVE_CONNECT_MAX_CHARS,
  LIVE_CONNECT_MESSAGES,
  LIVE_INSTRUCTIONS_MAX_CHARS,
  LIVE_MEMORIES_MAX_CHARS,
  LIVE_SWITCH_MAX_CHARS,
  LIVE_SWITCH_MESSAGES,
  LIVE_TOOL_DECLARATIONS,
  MAX_SNIPPET_CHARS,
  MAX_SPEAK_CHARS,
  VOICE_WORK_PREFIX,
  buildLiveContextSwitchNote,
  buildLiveSystemInstruction,
  classifyLiveActivity,
  describeVoiceActivity,
  extractAssistantText,
  formatLiveContextMessages,
  isShortAgentUpdate,
  stripForSpeech,
  trimSnippet,
  type VoiceAgentSummary,
  type VoiceLiveState,
  type VoiceMessageSnippet,
  type VoiceWorkspaceContext,
} from "./prompts";

export {
  registerVoiceRoutes,
  type VoiceRoutesDeps,
  type VoiceSocketData,
  type VoiceTurnMeta,
} from "./routes";
