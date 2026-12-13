// Pure provider-agnostic helpers for voice relay and live modes: sentence
// boundary detection, echo suppression, flush timing, activity classification,
// assistant text extraction, system instructions, and live tool declarations.

import type { VoiceToolDeclaration } from "./provider";

export const MAX_SNIPPET_CHARS = 1600;
export const MAX_SPEAK_CHARS = 1400;
const MIN_STREAM_SENTENCE_CHARS = 20;
const TRANSCRIPT_FLUSH_SENTENCE_MS = 750;
const TRANSCRIPT_FLUSH_CLAUSE_MS = 1800;
const SENTENCE_END_RE = /[.?!]["')\]]*\s*$/;
const BASH_TOOL_RE = /^(?:bash|shell|exec|terminal)$/i;
const EDIT_TOOL_RE = /^(?:write|edit|apply_patch|patch|notebook_edit)$/i;
const READ_TOOL_RE = /^(?:read|grep|find|search|ls|glob)$/i;

export interface VoiceAgentSummary {
  id: string;
  title: string;
  status: string;
  queued: number;
  replied_at: number | null;
  cwd: string | null;
  activity?: string | null;
}

export interface VoiceMessageSnippet {
  role: string;
  text: string;
}

export interface VoiceLiveState {
  status: string;
  runId: string | null;
  liveText: string;
  generationKey: string | null;
  toolRunning?: boolean;
  activity?: string | null;
  replied_at?: number | null;
}

export const LIVE_TOOL_DECLARATIONS: readonly VoiceToolDeclaration[] = [
  {
    name: "send_to_agent",
    description:
      "Send a coding task, command, file edit, or repo question asynchronously to the active coding agent (or another agent by id).",
    parameters: {
      type: "OBJECT",
      properties: {
        message: {
          type: "STRING",
          description: "The instruction or question to send to the agent.",
        },
        agent_id: {
          type: "STRING",
          description:
            "Optional target agent id; defaults to the active agent.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "read_agent_reply",
    description:
      "Read the current status and recent messages from the active coding agent (or another agent by id).",
    parameters: {
      type: "OBJECT",
      properties: {
        agent_id: {
          type: "STRING",
          description: "Optional agent id; defaults to the active agent.",
        },
        limit: {
          type: "INTEGER",
          description: "Number of recent messages to read (default 4).",
        },
      },
    },
  },
  {
    name: "list_agents",
    description:
      "List the operator's coding agents along with their ids, titles, and current status.",
    parameters: {
      type: "OBJECT",
      properties: {},
    },
  },
];

export function extractAssistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) =>
      p &&
      typeof p === "object" &&
      (p as { type?: string }).type === "text" &&
      typeof (p as { text?: string }).text === "string"
        ? (p as { text: string }).text
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

export function classifyLiveActivity(
  live:
    | {
        tools?: readonly { name: string; status: string }[];
        nestedTools?: readonly { name: string; status: string }[];
        generation?: { message?: { content?: unknown } };
      }
    | undefined,
  runningShell: boolean,
): { activity: string; toolRunning: boolean } {
  const activeTools: string[] = [];
  for (const slot of live?.tools ?? []) {
    if (slot.status === "running" || slot.status === "pending")
      activeTools.push(slot.name);
  }
  for (const slot of live?.nestedTools ?? []) {
    if (slot.status === "running" || slot.status === "pending")
      activeTools.push(slot.name);
  }
  const content = live?.generation?.message?.content;
  if (Array.isArray(content)) {
    for (const part of content) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: string }).type === "toolCall" &&
        typeof (part as { name?: string }).name === "string"
      ) {
        activeTools.push((part as { name: string }).name);
      }
    }
  }
  if (runningShell || activeTools.some((n) => BASH_TOOL_RE.test(n))) {
    return { activity: "running a command", toolRunning: true };
  }
  if (activeTools.some((n) => EDIT_TOOL_RE.test(n))) {
    return { activity: "editing code", toolRunning: true };
  }
  if (activeTools.length > 0) {
    return {
      activity: activeTools.every((n) => READ_TOOL_RE.test(n))
        ? "reading code"
        : "working through tools",
      toolRunning: true,
    };
  }
  return { activity: "thinking", toolRunning: false };
}

export const describeVoiceActivity = classifyLiveActivity;

export function trimSnippet(text: string, max = MAX_SNIPPET_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function hasUnclosedFence(prefix: string): boolean {
  const matches = prefix.match(/```/g);
  return matches !== null && matches.length % 2 === 1;
}

/**
 * Extract complete sentences from streaming assistant text starting at `fromIndex`.
 * Splits on `.`, `!`, `?` (followed by whitespace or end-of-stream, skipping
 * mid-stream path tails like `src/web/voice.` and unclosed code fences) or
 * paragraph breaks (`\n\n`) once the candidate has at least 20 trimmed chars.
 */
export function extractCompleteSentences(
  text: string,
  fromIndex: number,
): { sentences: string[]; nextIndex: number } {
  const sentences: string[] = [];
  let cursor = fromIndex;
  const len = text.length;
  let i = fromIndex;

  while (i < len) {
    if (text[i] === "\n") {
      let j = i;
      let newlines = 0;
      while (
        j < len &&
        (text[j] === "\n" ||
          text[j] === "\r" ||
          text[j] === " " ||
          text[j] === "\t")
      ) {
        if (text[j] === "\n") newlines++;
        j++;
      }
      if (newlines >= 2) {
        const candidate = text.slice(cursor, i).trim();
        if (
          candidate.length >= MIN_STREAM_SENTENCE_CHARS &&
          !hasUnclosedFence(text.slice(0, i))
        ) {
          sentences.push(candidate);
          cursor = j;
          i = j;
          continue;
        }
      }
      i++;
      continue;
    }

    const ch = text[i];
    if (ch === "." || ch === "!" || ch === "?") {
      let end = i + 1;
      while (
        end < len &&
        (text[end] === "." || text[end] === "!" || text[end] === "?")
      ) {
        end++;
      }
      while (
        end < len &&
        (text[end] === '"' ||
          text[end] === "'" ||
          text[end] === ")" ||
          text[end] === "]")
      ) {
        end++;
      }
      const atEnd = end === len;
      const followedBySpace = !atEnd && /\s/.test(text[end]!);
      if (atEnd || followedBySpace) {
        const isTrailingPathDot =
          atEnd &&
          ch === "." &&
          end === i + 1 &&
          /[/_\\][A-Za-z0-9_-]+$/.test(text.slice(cursor, i));
        const candidate = text.slice(cursor, end).trim();
        if (
          !isTrailingPathDot &&
          candidate.length >= MIN_STREAM_SENTENCE_CHARS &&
          !hasUnclosedFence(text.slice(0, end))
        ) {
          sentences.push(candidate);
          cursor = end;
          i = end;
          continue;
        }
      }
      i = end;
      continue;
    }

    i++;
  }

  return { sentences, nextIndex: cursor };
}

export function isSelfEcho(
  candidate: string,
  spoken: string,
  elapsedMs: number,
): boolean {
  if (!spoken || elapsedMs > 12_000) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const c = norm(candidate);
  const sp = norm(spoken);
  if (!c || !sp) return false;
  if (sp.includes(c)) return true;
  const cWords = c.split(" ").filter((w) => w.length > 2);
  if (!cWords.length) return false;
  const spSet = new Set(sp.split(" "));
  const hits = cWords.filter((w) => spSet.has(w)).length;
  return hits / cWords.length >= 0.8;
}

export function transcriptFlushDelayMs(
  text: string,
  overrideMs?: number,
): number {
  if (overrideMs !== undefined) return overrideMs;
  return SENTENCE_END_RE.test(text.trim())
    ? TRANSCRIPT_FLUSH_SENTENCE_MS
    : TRANSCRIPT_FLUSH_CLAUSE_MS;
}

export function buildRelaySystemInstruction(
  agent: VoiceAgentSummary | null,
): string {
  const name = agent?.title || agent?.id || "the active agent";
  return [
    `You are ONLY a verbatim text-to-speech voice output for the coding agent "${name}".`,
    "The operator always speaks English (en-US). Always transcribe and interpret operator speech strictly in English.",
    "NEVER answer, comment on, or react to the operator's spoken audio yourself.",
    "ONLY speak when you receive a text input starting with [SPEAK].",
    "When you receive [SPEAK], read the text after [SPEAK] STRICTLY VERBATIM word-for-word in a natural English voice, with zero paraphrasing, zero commentary, and zero additions; only skip raw markdown formatting characters like backticks or asterisks.",
    "For any other audio input from the operator, respond with nothing.",
  ].join("\n");
}

export function buildLiveSystemInstruction(
  agent: VoiceAgentSummary | null,
  recent: VoiceMessageSnippet[],
): string {
  const name = agent?.title || agent?.id || "the active agent";
  const contextLines = recent
    .slice(-4)
    .map((m) => `${m.role}: ${trimSnippet(m.text, 280)}`);
  return [
    `You are the direct live voice assistant for the Recurse coding agent "${name}"${agent?.id ? ` (id: ${agent.id})` : ""}.`,
    "The operator always speaks English (en-US). Always transcribe and respond in concise, natural spoken English.",
    "Keep spoken replies brief and conversational — avoid reading raw markdown, code blocks, or long file paths verbatim.",
    "Delegate real coding, file inspection, edits, tests, and shell commands asynchronously using send_to_agent, and briefly confirm you handed it off.",
    "Use read_agent_reply or list_agents when the operator asks what an agent did or which agents exist. Never claim you ran commands or edited files yourself.",
    "When you receive a text message starting with [AGENT_UPDATE], announce the completed result to the operator naturally and concisely.",
    ...(contextLines.length
      ? ["Recent active-agent context:", ...contextLines]
      : []),
  ].join("\n");
}
