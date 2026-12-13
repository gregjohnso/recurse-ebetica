# Voice module

This folder owns the server side of operator voice sessions (`/api/voice/status`
and `/api/voice/ws`). It separates real-time voice engine wire protocols from
session orchestration so engines (Gemini Live, OpenAI Realtime, chained
STT+TTS, or local models) can be swapped or added without changing the browser
audio pipeline, agent watcher, sentence streamer, or tool bridge.

## Why it is arranged this way

- [provider.ts](provider.ts) defines the thin common contract (`VoiceProvider`,
  `VoiceBackendConnection`, `VoiceBackendEvent`, `VoiceThinkingLevel`, and
  capability metadata) with no Recurse agent or vendor dependencies.
- [relay_helpers.ts](relay_helpers.ts) holds pure session helpers: streaming
  sentence extraction, acoustic echo filtering, punctuation-aware flush timing,
  live activity classification, bounded Live Mode conversation context
  formatting (20 messages on connect, 12 on switch), `[voice-work] ` delegation
  helpers, short-vs-detailed update classification, system instructions, and
  tool declarations.
- [routes.ts](routes.ts) registers the operator-only, same-origin HTTP and
  WebSocket routes, bridges `VoiceProvider` events to the active coding agent
  (filtering out voice notes so Live Mode replies never mask worker replies),
  and persists Live Mode spoken turns as passive chronological `recurse.note`
  entries via `recordVoiceTurn`. It never encodes or parses vendor wire frames.
- Adapters such as [gemini_live.ts](gemini_live.ts) isolate each engine's
  transport, authentication, setup framing (including Live Mode `thinkingConfig`,
  `NON_BLOCKING` tools, and `interactionStatus`), and tool call translation
  behind `VoiceProvider`.
- [index.ts](index.ts) is the thin barrel exported to [../app.ts](../app.ts) and
  [../../../tests/backend/http_voice.test.ts](../../../tests/backend/http_voice.test.ts).

## Adding a new voice provider

1. Create an adapter file in this folder (for example `openai_realtime.ts`)
   exporting a factory that returns a `VoiceProvider`:
   - Fill `capabilities` with a stable `id`, display `label`, `model`,
     supported `voices`, `defaultVoice`, supported `modes`, and PCM
     `inputSampleRate` / `outputSampleRate`.
   - Implement `isAvailable()` to check whether the provider's credentials or
     endpoint are configured.
   - Implement `connect(options, onEvent)` to establish the backend session,
     translate inbound frames into normalized `VoiceBackendEvent` values, and
     return a `VoiceBackendConnection` (`sendAudio`, `sendText`,
     `sendToolResponses`, `close`).
2. Re-export the factory from [index.ts](index.ts).
3. Pass the provider in the `providers` array when calling
   `registerVoiceRoutes` in [../app.ts](../app.ts). `/api/voice/status`
   advertises its capabilities automatically, `/api/voice/ws?provider=<id>`
   routes to it, and the browser plays back audio at the provider's reported
   `sampleRate`.
