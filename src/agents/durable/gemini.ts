// Pi's built-in `google` provider as Recurse's Gemini API route. Its key comes
// only from Settings' reserved GEMINI_CREDENTIAL slot in auth.json: never
// GEMINI_API_KEY, and never the `google` slot that a custom provider named
// google owns. Only Gemini API models receive the key. Stream events, replies
// and error text leave the provider with the key masked; Pi extensions never
// see raw Gemini chunks. MCP servers cannot borrow the key (isChatOnlyProvider).
import {
  type ApiKeyAuth,
  type AssistantMessage,
  type AssistantMessageEvent,
  createAssistantMessageEventStream,
  type CredentialStore,
  type Provider,
} from "@earendil-works/pi-ai";
import { GEMINI_CREDENTIAL } from "../../auth/provider_store";

const CHAT_ONLY_AUTH = Symbol("chat-only provider auth");
/** Settings' shortest Gemini key; real keys have 39 characters. */
const RENAME_FIELDS_MIN_KEY_LENGTH = 20;

/** The Gemini key, read only from Settings' reserved auth.json slot. */
export function geminiKeyAuth(credentials: CredentialStore): ApiKeyAuth {
  return {
    name: "Gemini API key",
    resolve: async ({ signal }) => {
      const saved = await credentials.read(GEMINI_CREDENTIAL, { signal });
      if (saved?.type !== "api_key" || !saved.key) return undefined;
      return { auth: { apiKey: saved.key }, source: "stored credential" };
    },
  };
}

/** Whether `provider`'s key serves chat only, never MCP servers. */
export function isChatOnlyProvider(provider: Provider | undefined): boolean {
  return Boolean(provider && Reflect.get(provider, CHAT_ONLY_AUTH));
}

/** One stream's redaction. Open text and thinking blocks hold back a trailing
 * key prefix, so no concatenation of deltas or snapshots spells the key. */
function geminiRedaction(apiKey: string) {
  // The key's bytes and how JSON renders them; the mask's ends never occur in
  // the key, so a mask and its neighbours cannot spell it.
  const patterns = [
    ...new Set([apiKey, JSON.stringify(apiKey).slice(1, -1)]),
  ].sort((a, b) => b.length - a.length);
  let mask = "[redacted]";
  for (
    let code = 0x2588;
    patterns.some(
      (key) =>
        mask.includes(key) ||
        key.includes(mask[0]!) ||
        key.includes(mask.at(-1)!),
    );
    code++
  )
    mask = String.fromCharCode(code);
  const containsKey = (text: string) =>
    patterns.some((key) => text.includes(key));
  const redact = (text: string) => {
    if (!containsKey(text)) return text;
    const safe = patterns.reduce(
      (value, key) => value.replaceAll(key, mask),
      text,
    );
    return containsKey(safe) ? mask : safe;
  };
  // Every string, including arbitrary metadata keys. Field names stay intact
  // for keys shorter than Settings accepts, which could rename message fields.
  const renameFields = apiKey.length >= RENAME_FIELDS_MIN_KEY_LENGTH;
  const fields = <T extends object>(
    value: T,
    keep: readonly string[] = [],
  ): T =>
    Object.fromEntries(
      Object.entries(value).map(([name, item]) =>
        keep.includes(name)
          ? [name, item]
          : [renameFields ? redact(name) : name, metadata(item)],
      ),
    ) as T;
  const metadata = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(metadata);
    if (value && typeof value === "object") return fields(value);
    return value;
  };
  type Streaming = { shown: string; read: number };
  const streaming = new Map<number, Streaming>();
  const ended = new Set<number>();
  const advance = (block: Streaming, raw: string) => {
    for (;;) {
      const found = patterns
        .map((pattern) => ({ pattern, at: raw.indexOf(pattern, block.read) }))
        .filter(({ at }) => at >= 0)
        .sort((a, b) => a.at - b.at || b.pattern.length - a.pattern.length)[0];
      if (!found) break;
      block.shown += raw.slice(block.read, found.at) + mask;
      block.read = found.at + found.pattern.length;
    }
    const unread = raw.length - block.read;
    const held = Math.max(
      ...patterns.map((key) => {
        let size = Math.min(key.length - 1, unread);
        while (size > 0 && !raw.endsWith(key.slice(0, size))) size--;
        return size;
      }),
    );
    const safe = raw.length - held;
    block.shown += raw.slice(block.read, safe);
    block.read = safe;
  };
  const keep = ["role", "api", "provider", "model", "stopReason"];
  const message = (reply: AssistantMessage) => fields(reply, keep);
  const partial = (reply: AssistantMessage): AssistantMessage => ({
    ...fields(reply, [...keep, "content"]),
    content: reply.content.map((block, index) => {
      if (
        ended.has(index) ||
        (block.type !== "text" && block.type !== "thinking")
      )
        return fields(block);
      const shown = streaming.get(index);
      return {
        ...fields(block, [block.type]),
        [block.type]: shown?.shown ?? "",
      };
    }),
  });
  // The adapter can emit text and tool deltas before it knows the turn failed.
  return (event: AssistantMessageEvent): AssistantMessageEvent => {
    if (event.type === "done")
      return { ...event, message: message(event.message) };
    if (event.type === "error")
      return { ...event, error: message(event.error) };
    let delta: string | undefined;
    if (event.type === "text_delta" || event.type === "thinking_delta") {
      let block = streaming.get(event.contentIndex);
      if (!block)
        streaming.set(event.contentIndex, (block = { shown: "", read: 0 }));
      const current = event.partial.content[event.contentIndex];
      const before = block.shown.length;
      if (current?.type === "text") advance(block, current.text);
      if (current?.type === "thinking") advance(block, current.thinking);
      delta = block.shown.slice(before);
    }
    if (event.type === "text_end" || event.type === "thinking_end") {
      streaming.delete(event.contentIndex);
      ended.add(event.contentIndex);
    }
    return {
      ...fields(event, ["type", "partial"]),
      partial: partial(event.partial),
      ...(delta === undefined ? {} : { delta }),
    };
  };
}

/** Pi hands the resolved key to the provider call, before any reply or error
 * leaves the provider; mask it there. */
export function withGeminiTransport(provider: Provider): Provider {
  return new Proxy(provider, {
    get(target, key) {
      if (key === CHAT_ONLY_AUTH) return true;
      if (key === "stream" || key === "streamSimple")
        return (
          ...[model, context, options]: Parameters<Provider["streamSimple"]>
        ) => {
          const apiKey = options?.apiKey;
          if (!apiKey) return target[key](model, context, options);
          // Pi's Google provider sends every model through the Gemini API, even
          // a model kept from an earlier custom `google` route.
          if (model.api !== "google-generative-ai")
            throw new Error(
              `The Gemini API key works only with Gemini API models, not ${model.provider}/${model.id}. Choose the model again.`,
            );
          const redact = geminiRedaction(apiKey);
          // Raw chunks could carry a key split across them, so Pi extensions
          // see only the redacted Pi events for Gemini.
          const { onProviderStreamEvent: _raw, ...sent } = options;
          const stream = target[key](model, context, sent);
          // Pi's adapter reports failures as error events; its stream never throws.
          const redacted = createAssistantMessageEventStream();
          void (async () => {
            for await (const event of stream) redacted.push(redact(event));
            redacted.end();
          })();
          return redacted;
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
