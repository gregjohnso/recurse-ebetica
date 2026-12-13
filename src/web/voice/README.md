# Voice module

This folder owns the server side of operator Live voice sessions
(`/api/voice/status` and `/api/voice/ws`). It is a self-contained plug-in that
separates real-time voice wire protocols from event-driven session bridging so
engines (Gemini Live, OpenAI Realtime, etc.) can be added without touching the
rest of Recurse.

## Why it is arranged this way

- [provider.ts](provider.ts) defines the thin vendor-neutral contract
  (`VoiceProvider`, `VoiceBackendConnection`, `VoiceBackendEvent`,
  `VoiceThinkingLevel`, and capability metadata).
- [gemini_live.ts](gemini_live.ts) isolates the Gemini Live
  `BidiGenerateContent` transport, setup framing (`thinkingConfig`,
  `NON_BLOCKING` tools, `scheduling` forwarding, and `interactionStatus`), and
  tool translation behind `VoiceProvider`.
- [prompts.ts](prompts.ts) holds pure Live helpers: activity classification,
  speech/snippet formatting, bounded workspace context (20 messages on connect,
  12 on switch), short-vs-detailed update classification, system instructions,
  and tool declarations.
- [session.ts](session.ts) runs the event-driven Live session bridge:
  subscribes to conversation updates, tracks coding-agent replies strictly by
  monotonic `EntryId` watermark (no idle polling, no string deduplication),
  executes tool calls (`send_to_agent`, `read_agent_reply`, `list_agents`), and
  persists spoken turns via `recordVoiceTurn`.
- [routes.ts](routes.ts) registers the operator-only, same-origin HTTP and
  WebSocket routes, writes structured `voice.jsonl` logs, and delegates
  WebSocket lifecycle to [session.ts](session.ts).
- [index.ts](index.ts) is the thin barrel exported to [../app.ts](../app.ts) and
  [../../../tests/backend/http_voice.test.ts](../../../tests/backend/http_voice.test.ts).

## Adding a new voice provider

1. Create an adapter file in this folder exporting a `VoiceProvider` factory.
2. Re-export the factory from [index.ts](index.ts).
3. Pass it in the `providers` array when calling `registerVoiceRoutes` in
   [../app.ts](../app.ts). `/api/voice/status` advertises its capabilities and
   `/api/voice/ws?provider=<id>` routes to it automatically.
