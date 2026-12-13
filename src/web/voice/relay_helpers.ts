// Pure provider-agnostic helpers for voice relay and live modes: sentence
// boundary detection, echo suppression, flush timing, activity classification,
// assistant text extraction, system instructions, and live tool declarations.

import type { VoiceToolDeclaration } from "./provider";

export const MAX_SNIPPET_CHARS = 1600;
export const MAX_SPEAK_CHARS = 1400;
export const VOICE_WORK_PREFIX = "[voice-work] ";
export const LIVE_CONNECT_MESSAGES = 20;
export const LIVE_CONNECT_MAX_CHARS = 12_000;
export const LIVE_SWITCH_MESSAGES = 12;
export const LIVE_SWITCH_MAX_CHARS = 6_000;
const SHORT_UPDATE_MAX_CHARS = 220;
const SHORT_UPDATE_MAX_SENTENCES = 2;
const LIVE_RECENT_WINDOW = 6;
const LIVE_RECENT_MSG_CHARS = 1200;
const LIVE_EARLIER_MSG_CHARS = 450;
const MIN_STREAM_SENTENCE_CHARS = 20;
const TRANSCRIPT_FLUSH_SENTENCE_MS = 750;
const TRANSCRIPT_FLUSH_CLAUSE_MS = 1800;
const SENTENCE_END_RE = /[.?!]["')\]]*\s*$/;
const BASH_TOOL_RE = /^(?:bash|shell|exec|terminal)$/i;
const EDIT_TOOL_RE = /^(?:write|edit|apply_patch|patch|notebook_edit)$/i;
const READ_TOOL_RE = /^(?:read|grep|find|search|ls|glob)$/i;
const PROVENANCE_LINE_RE =
  /^\[recurse-(?:origin|from|from-name|delivery):[^\]]*\]$/i;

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
  fromVoice?: boolean;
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
      "Start a background coding task, shell command, file read/edit, or heavy analysis asynchronously in this workspace (or another workspace by id).",
    parameters: {
      type: "OBJECT",
      properties: {
        message: {
          type: "STRING",
          description: "The background work instruction or question to run.",
        },
        agent_id: {
          type: "STRING",
          description:
            "Optional target workspace/agent id; defaults to the active workspace.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "read_agent_reply",
    description:
      "Read the current status and recent messages from this workspace (or another workspace by id), including full background work results.",
    parameters: {
      type: "OBJECT",
      properties: {
        agent_id: {
          type: "STRING",
          description:
            "Optional workspace/agent id; defaults to the active workspace.",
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
      "List the operator's workspaces/agents along with their ids, titles, and current status.",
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

export function isShortAgentUpdate(text: string): boolean {
  if (text.includes("```")) return false;
  const nonEmptyLines = text.split(/\r?\n/).filter((line) => line.trim());
  if (nonEmptyLines.length > SHORT_UPDATE_MAX_SENTENCES) return false;
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > SHORT_UPDATE_MAX_CHARS) return false;
  const sentences = clean
    .split(/(?:[.!?]+["')\]]*)(?:\s+|$)/)
    .map((part) => part.trim())
    .filter(Boolean);
  return sentences.length <= SHORT_UPDATE_MAX_SENTENCES;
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
  if (!spoken || elapsedMs > 4_000) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const c = norm(candidate);
  const sp = norm(spoken);
  return c.length >= 6 && !!sp && sp.includes(c);
}

/**
 * Detect unmistakable long verbatim acoustic self-echo (>=36 normalized chars
 * appearing verbatim in what the voice assistant just spoke within 15s), used
 * even when Live generated a reply to its own echo.
 */
export function isVerbatimLongEcho(
  candidate: string,
  spoken: string,
  elapsedMs: number,
): boolean {
  if (!spoken || elapsedMs > 15_000) return false;
  const norm = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const c = norm(candidate);
  const sp = norm(spoken);
  return c.length >= 36 && !!sp && sp.includes(c);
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

function stripProvenanceLines(text: string): string {
  const lines = text.split(/\r?\n/);
  let start = 0;
  while (
    start < lines.length &&
    (!lines[start]!.trim() || PROVENANCE_LINE_RE.test(lines[start]!.trim()))
  ) {
    start++;
  }
  let end = lines.length;
  while (
    end > start &&
    (!lines[end - 1]!.trim() || PROVENANCE_LINE_RE.test(lines[end - 1]!.trim()))
  ) {
    end--;
  }
  return lines.slice(start, end).join("\n");
}

/**
 * Format recent conversation turns for Live Mode context, keeping the last 6
 * turns longer (up to 1,200 chars each) and earlier turns compact (up to 450
 * chars each), bounded by `maxChars` while preserving the newest turns.
 */
export function formatLiveContextMessages(
  messages: readonly VoiceMessageSnippet[],
  maxChars: number,
  maxMessages = LIVE_CONNECT_MESSAGES,
): string[] {
  const slice = messages.slice(-maxMessages);
  const recentCutoff = Math.max(0, slice.length - LIVE_RECENT_WINDOW);
  const formatted: string[] = [];
  for (let i = 0; i < slice.length; i++) {
    const m = slice[i]!;
    const cleaned = stripProvenanceLines(m.text);
    const limit =
      i >= recentCutoff ? LIVE_RECENT_MSG_CHARS : LIVE_EARLIER_MSG_CHARS;
    const body = trimSnippet(cleaned || m.text, limit);
    if (!body) continue;
    formatted.push(`${m.role}: ${body}`);
  }
  const kept: string[] = [];
  let used = 0;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const line = formatted[i]!;
    const extra = kept.length > 0 ? line.length + 1 : line.length;
    if (used + extra > maxChars) {
      if (kept.length === 0 && maxChars > 0) {
        kept.push(trimSnippet(line, maxChars));
      }
      break;
    }
    kept.push(line);
    used += extra;
  }
  return kept.reverse();
}

function describeBusyAgents(
  allAgents: readonly VoiceAgentSummary[] | undefined,
  activeId?: string | null,
): string | null {
  if (!allAgents?.length) return null;
  const busy = allAgents
    .filter((a) => a.status === "running" && a.id !== activeId)
    .slice(0, 8)
    .map((a) => `"${a.title || a.id}" (id: ${a.id})`);
  if (!busy.length) return null;
  return `Other busy agents: ${busy.join(", ")}.`;
}

export function buildLiveSystemInstruction(
  agent: VoiceAgentSummary | null,
  recent: VoiceMessageSnippet[],
  allAgents?: readonly VoiceAgentSummary[],
): string {
  const name = agent?.title || agent?.id || "this workspace";
  const metaParts = [
    `Workspace: "${name}"${agent?.id ? ` (id: ${agent.id})` : ""}`,
    `status: ${agent?.status ?? "idle"}`,
    ...(agent?.cwd ? [`cwd: ${agent.cwd}`] : []),
    ...(agent?.activity ? [`activity: ${agent.activity}`] : []),
  ];
  const busyLine = describeBusyAgents(allAgents, agent?.id);
  const contextLines = formatLiveContextMessages(
    recent,
    LIVE_CONNECT_MAX_CHARS,
    LIVE_CONNECT_MESSAGES,
  );
  return [
    `You are the operator's main voice assistant for the Recurse workspace "${name}"${agent?.id ? ` (id: ${agent.id})` : ""}.`,
    `${metaParts.join(", ")}.`,
    ...(busyLine ? [busyLine] : []),
    "The operator always speaks English (en-US). Always transcribe and respond in concise, natural spoken English.",
    'Speak strictly in first person ("I\'ll check that now", "Done — I found..."). NEVER refer to "the coding agent" or "the agent" in third person as a separate entity.',
    "Treat send_to_agent as your own background worker hands for code edits, shell commands, log or file reads, tests, and heavy analysis. Briefly confirm in first person when you kick off background work.",
    "Use read_agent_reply or list_agents when the operator asks for full prior details or which workspaces exist. Never claim you already ran commands or edited files before the result returns.",
    "When you receive [AGENT_UPDATE_SHORT] (a short 1-2 sentence result, <=220 chars), read it directly and verbatim in first person.",
    "When you receive [AGENT_UPDATE] (a longer or detailed result), give a crisp 1-2 sentence first-person spoken summary — the full details are folded in the thread — and offer to read the full breakdown if they want.",
    "If the operator explicitly asks you to read a result verbatim or read the full details, call read_agent_reply and read the text faithfully word-for-word, skipping only raw markdown punctuation.",
    ...(contextLines.length
      ? [
          `Recent workspace context (${contextLines.length} messages):`,
          ...contextLines,
        ]
      : []),
  ].join("\n");
}

export function buildLiveContextSwitchNote(
  agent: VoiceAgentSummary | null,
  cid: string,
  recent: VoiceMessageSnippet[],
  allAgents?: readonly VoiceAgentSummary[],
): string {
  const title = agent?.title || cid;
  const metaParts = [
    `id: ${cid}`,
    `status: ${agent?.status ?? "idle"}`,
    ...(agent?.cwd ? [`cwd: ${agent.cwd}`] : []),
    ...(agent?.activity ? [`activity: ${agent.activity}`] : []),
  ];
  const busyLine = describeBusyAgents(allAgents, cid);
  const contextLines = formatLiveContextMessages(
    recent,
    LIVE_SWITCH_MAX_CHARS,
    LIVE_SWITCH_MESSAGES,
  );
  return [
    `[CONTEXT_SWITCH] Operator switched to agent "${title}" (${metaParts.join(", ")}).`,
    ...(busyLine ? [busyLine] : []),
    ...(contextLines.length
      ? [`Recent messages (${contextLines.length}):`, ...contextLines]
      : []),
    "Do not speak until the operator addresses you.",
  ].join("\n");
}
