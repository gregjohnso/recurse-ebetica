// Pure provider-agnostic Live voice helpers: activity classification,
// spoken-text formatting, context window formatting, system instructions,
// context-switch notes, and tool declarations.

import type { VoiceToolDeclaration } from "./provider";

export const MAX_SNIPPET_CHARS = 1600;
export const MAX_SPEAK_CHARS = 1400;
export const VOICE_WORK_PREFIX = "[voice-work] ";
export const LIVE_CONNECT_MESSAGES = 40;
export const LIVE_CONNECT_MAX_CHARS = 32_000;
export const LIVE_SWITCH_MESSAGES = 20;
export const LIVE_SWITCH_MAX_CHARS = 14_000;
export const LIVE_INSTRUCTIONS_MAX_CHARS = 10_000;
export const LIVE_MEMORIES_MAX_CHARS = 6_000;

const SHORT_UPDATE_MAX_CHARS = 220;
const SHORT_UPDATE_MAX_SENTENCES = 2;
const LIVE_RECENT_WINDOW = 10;
const LIVE_RECENT_MSG_CHARS = 2400;
const LIVE_EARLIER_MSG_CHARS = 700;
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
  id: number;
  role: string;
  text: string;
  fromVoice?: boolean;
}

export interface VoiceLiveState {
  status: string;
  toolRunning?: boolean;
  activity?: string | null;
  replied_at?: number | null;
}

export interface VoiceWorkspaceContext {
  instructions?: string;
  memories?: string;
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

export function stripForSpeech(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[`*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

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
 * Format recent conversation turns for Live context, keeping the last 6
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

function trimBlock(text: string | undefined, maxChars: number): string {
  const clean = (text ?? "").trim();
  if (!clean) return "";
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

export function buildLiveSystemInstruction(
  agent: VoiceAgentSummary | null,
  recent: VoiceMessageSnippet[],
  allAgents?: readonly VoiceAgentSummary[],
  workspaceContext?: VoiceWorkspaceContext | null,
): string {
  const name = agent?.title || agent?.id || "this workspace";
  const metaParts = [
    `Workspace: "${name}"${agent?.id ? ` (id: ${agent.id})` : ""}`,
    `status: ${agent?.status ?? "idle"}`,
    ...(agent?.cwd ? [`cwd: ${agent.cwd}`] : []),
    ...(agent?.activity ? [`activity: ${agent.activity}`] : []),
  ];
  const busyLine = describeBusyAgents(allAgents, agent?.id);
  const instructionsBlock = trimBlock(
    workspaceContext?.instructions,
    LIVE_INSTRUCTIONS_MAX_CHARS,
  );
  const memoriesBlock = trimBlock(
    workspaceContext?.memories,
    LIVE_MEMORIES_MAX_CHARS,
  );
  const contextLines = formatLiveContextMessages(
    recent,
    LIVE_CONNECT_MAX_CHARS,
    LIVE_CONNECT_MESSAGES,
  );
  return [
    `You are the operator's voice teammate for the Recurse workspace "${name}"${agent?.id ? ` (id: ${agent.id})` : ""}.`,
    `${metaParts.join(", ")}.`,
    ...(busyLine ? [busyLine] : []),
    "The operator always speaks English (en-US). Always transcribe and respond in concise, natural spoken English.",
    'Talk like a sharp engineering teammate, NOT customer support. Default to 1-2 short, direct sentences. NEVER say "I hear your frustration", "I understand your frustration", "I apologize", "I will ensure our communication remains clear", or generic filler like "maintaining low latency and adhering to format rules".',
    'Speak strictly in first person ("On it — checking that now.", "Done — I found..."). NEVER refer to "the coding agent" or "the agent" in third person.',
    "Know your exact context honestly: right now you have this workspace's project instructions (AGENTS.md), workspace memories, recent conversation history (up to 40 messages), cwd, and running workspaces. You do NOT directly see files on disk, shell output, git history, or older compacted transcripts.",
    'DELEGATE BY DEFAULT on substantive technical questions: whenever the operator asks about code details, architecture tradeoffs, debugging, logs, git/PR state, file contents, or anything needing deep reasoning or verification, do NOT wing a shallow or generic answer. Give a crisp 1-sentence handoff (e.g., "Let me dig into the code on that.") and invoke send_to_agent so your full background workspace investigates with complete history, files, and tools.',
    "Answer directly ONLY for quick conversational follow-ups, simple clarifications, or status/facts already clearly present in your loaded context.",
    "NEVER invent technical explanations, causes, or tool outcomes. If something isn't in your context, say so plainly in one sentence and call send_to_agent to verify.",
    "HARD RULE: NEVER say you are checking, inspecting, reading, auditing, fixing, running, or deploying anything unless you invoke send_to_agent in that same turn.",
    "When send_to_agent returns a short result (short: true) or you receive [AGENT_UPDATE_SHORT], speak it directly in first person. When longer (or on [AGENT_UPDATE]), give a 1-2 sentence first-person summary — details are folded in the thread — and offer to read more if asked.",
    "Use read_agent_reply or list_agents when asked for full prior details or which workspaces exist. If asked to read a result verbatim, call read_agent_reply and read it faithfully, skipping only raw markdown punctuation.",
    ...(instructionsBlock
      ? ["Workspace instructions (AGENTS.md):", instructionsBlock]
      : []),
    ...(memoriesBlock ? ["Workspace memories:", memoriesBlock] : []),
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
  workspaceContext?: VoiceWorkspaceContext | null,
): string {
  const title = agent?.title || cid;
  const metaParts = [
    `id: ${cid}`,
    `status: ${agent?.status ?? "idle"}`,
    ...(agent?.cwd ? [`cwd: ${agent.cwd}`] : []),
    ...(agent?.activity ? [`activity: ${agent.activity}`] : []),
  ];
  const busyLine = describeBusyAgents(allAgents, cid);
  const instructionsBlock = trimBlock(
    workspaceContext?.instructions,
    Math.floor(LIVE_INSTRUCTIONS_MAX_CHARS / 2),
  );
  const memoriesBlock = trimBlock(
    workspaceContext?.memories,
    Math.floor(LIVE_MEMORIES_MAX_CHARS / 2),
  );
  const contextLines = formatLiveContextMessages(
    recent,
    LIVE_SWITCH_MAX_CHARS,
    LIVE_SWITCH_MESSAGES,
  );
  return [
    `[CONTEXT_SWITCH] Operator switched to agent "${title}" (${metaParts.join(", ")}).`,
    ...(busyLine ? [busyLine] : []),
    ...(instructionsBlock
      ? ["Workspace instructions (AGENTS.md):", instructionsBlock]
      : []),
    ...(memoriesBlock ? ["Workspace memories:", memoriesBlock] : []),
    ...(contextLines.length
      ? [`Recent messages (${contextLines.length}):`, ...contextLines]
      : []),
    "Do not speak until the operator addresses you.",
  ].join("\n");
}
