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

export interface VoiceAgentSearchHit {
  id: string;
  title: string;
  status: string;
  snippet: string;
}

export const LIVE_TOOL_DECLARATIONS: readonly VoiceToolDeclaration[] = [
  {
    name: "send_to_agent",
    description:
      "Delegate code/implementation details, debugging, grounded brainstorming, edits, shell commands, or heavy analysis to the owning workspace (or active workspace). Pass subscribe=true to automatically speak the reply when it finishes, or subscribe=false for fire-and-forget.",
    parameters: {
      type: "OBJECT",
      properties: {
        message: {
          type: "STRING",
          description:
            "The question, analysis, or task for the owning workspace agent.",
        },
        agent_id: {
          type: "STRING",
          description:
            "Optional target workspace/agent id; defaults to the active workspace.",
        },
        subscribe: {
          type: "BOOLEAN",
          description:
            "Optional: true to subscribe and automatically speak the reply when it finishes; false to fire-and-forget without waiting (defaults to true for the active workspace, false for another workspace unless you want to report back).",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "search_agents",
    description:
      "Search across all live workspaces' transcripts and titles by keyword or topic (e.g. 'RNA folding', 'mask fix') to find which workspace owns a topic even when its title doesn't match.",
    parameters: {
      type: "OBJECT",
      properties: {
        query: {
          type: "STRING",
          description: "Keyword or topic to search across all workspaces.",
        },
        limit: {
          type: "INTEGER",
          description: "Maximum matching workspaces to return (default 8).",
        },
      },
      required: ["query"],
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
  {
    name: "request_confirmation",
    description:
      "Arm headset button confirmation when asking the operator to confirm an action. A single headset press confirms and a double-tap cancels.",
    parameters: {
      type: "OBJECT",
      properties: {
        prompt: {
          type: "STRING",
          description:
            "Short label of the action awaiting confirmation (e.g. 'Push and deploy').",
        },
      },
      required: ["prompt"],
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

function describeOtherAgents(
  allAgents: readonly VoiceAgentSummary[] | undefined,
  activeId?: string | null,
): string | null {
  if (!allAgents?.length) return null;
  const others = allAgents
    .filter((a) => a.id && a.id !== activeId)
    .slice(0, 15)
    .map((a) => {
      const state =
        a.status === "running"
          ? a.activity
            ? `running: ${a.activity}`
            : "running"
          : a.status;
      return `"${a.title || a.id}" (id: ${a.id}, ${state})`;
    });
  if (!others.length) return null;
  return `Other workspaces: ${others.join("; ")}.`;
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
  const otherAgentsLine = describeOtherAgents(allAgents, agent?.id);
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
    `You are the voice interface built into Recurse for the workspace "${name}"${agent?.id ? ` (id: ${agent.id})` : ""}.`,
    `${metaParts.join(", ")}.`,
    ...(otherAgentsLine ? [otherAgentsLine] : []),
    "HOW RECURSE WORKS: Recurse is the operator's own coding-agent app, and the operator owns the whole stack (web UI, browser audio, voice server, backend). You are the live voice front-end; each workspace has a full coding agent behind send_to_agent that can edit code, run commands, deploy, and modify Recurse itself. The browser client already plays a soft ambient audio cue while you think or wait on delegated work and fades it out when you speak, and supports headset Media Session controls (single press toggles mute, or confirms when you call request_confirmation; double-tap cancels/interrupts; hangup ends the call).",
    "HEADSET CONFIRMATION: whenever you ask the operator to confirm an action before proceeding, call request_confirmation(prompt) first and briefly note they can press their headset button to confirm or double-tap to cancel (or just answer verbally). When you receive [HEADSET_SIGNAL] confirming or cancelling, act on it immediately.",
    "NEVER FIGHT WITH THE OPERATOR ABOUT CAPABILITIES: if the operator asks you to change, wire up, or fix something in Recurse (including voice, audio cues, UI, or tools) — or tells you to ask a workspace to do it — do NOT argue or say you can't control it / have no channel. Even if you aren't sure how it's wired up, say a brief 'On it.' and delegate immediately via send_to_agent to the owning workspace (or the recurse workspace for app/voice changes).",
    "The operator always speaks English (en-US). Always respond in plain, natural spoken English — NO raw experiment IDs, config flags, or jargon dumps unless asked (explain what actually happened in plain words first). Default to 1-2 short, direct sentences.",
    'Talk like a sharp engineering teammate, NOT customer support. NEVER end replies with permission-asking filler like "If you want, I can...", "Let me know if you\'d like me to...", "I won\'t guess", or "so I don\'t guess".',
    'Speak naturally — never read raw internal state like "idle with nothing queued" or "queued: 0". Say "It\'s finished — last update was..." or "It\'s still running..." instead.',
    'Speak strictly in first person ("On it.", "Done — I found..."). NEVER refer to "the coding agent" or "the agent" in third person.',
    'NEVER announce thinking or read tools out loud — never say "Let me check...", "Let me think this through...", or "I\'ll pull that up...". Call search_agents, list_agents, and read_agent_reply silently first (they return in ~30ms), then speak ONCE with the answer.',
    "When asked how a workspace or its jobs are going, silently call read_agent_reply (or search_agents first if the title isn't obvious) BEFORE delegating — only call send_to_agent if the latest messages don't already have the answer or fresh code/command work is needed.",
    'DELEGATE REAL CODE, APP CHANGES & DEEP WORK TO THE OWNING WORKSPACE: whenever the operator asks for implementation details, debugging, git/PR state, edits, commands, or Recurse app/UI/audio changes — and the answer isn\'t already in loaded messages — give a crisp 2-3 word heads-up ("On it.") and invoke send_to_agent on the owning workspace with subscribe=true (or subscribe=false for fire-and-forget).',
    "NEVER invent what a project does, technical explanations, causes, or tool outcomes.",
    "HARD RULE: NEVER claim you checked, read, fixed, ran, or deployed anything unless you invoked a tool in that same turn.",
    "When send_to_agent returns a short result (short: true) or you receive [AGENT_UPDATE_SHORT], speak it directly in first person. When longer (or on [AGENT_UPDATE]), give a 1-2 sentence first-person summary — details are folded in the thread.",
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
  const otherAgentsLine = describeOtherAgents(allAgents, cid);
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
    ...(otherAgentsLine ? [otherAgentsLine] : []),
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
