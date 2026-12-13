import { expect, test } from "bun:test";
import {
  splitVoiceWorkBoundary,
  voiceWorkStatusLabel,
  voiceWorkTaskPreview,
} from "../../web/thread-render/voice-work.js";
import type { ActivityBoundary } from "../../web/thread-render/activity-boundary.js";
import type { MessageEntry, ToolEntry, Turn } from "../../web/types.js";

function makeBoundary(
  userText: string,
  opts: {
    open?: boolean;
    tools?: number;
    codingReply?: string;
    voiceReplies?: { before?: string; after?: string };
  } = {},
): ActivityBoundary {
  const user: MessageEntry = {
    kind: "user",
    offset: 1,
    role: "user",
    origin: "operator",
    content: userText,
  };
  const tools: ToolEntry[] = Array.from(
    { length: opts.tools ?? 0 },
    (_, i) => ({
      kind: "tool",
      offset: 2 + i,
      seq: i,
      name: "bash",
      input: "bun test",
      stat: { kind: "shell" },
      status: "ok",
    }),
  );
  const codingAssistant: MessageEntry | null = opts.codingReply
    ? {
        kind: "assistant",
        offset: 10,
        role: "assistant",
        content: opts.codingReply,
        model_responses: [{ model: "claude-opus-4-6", provider: "anthropic" }],
      }
    : null;
  const turn: Turn = {
    turn_id: "t1",
    status: opts.open ? "open" : "idle",
    open: Boolean(opts.open),
    partial: false,
    started_at: null,
    ended_at: null,
    summary: null,
    segments: [],
  };
  const segments = [];
  if (opts.voiceReplies?.before) {
    segments.push({ user: [user], tools: [], assistant: null, summary: null });
    segments.push({
      user: [],
      tools: [],
      assistant: {
        kind: "assistant" as const,
        offset: 1.5,
        role: "assistant" as const,
        content: opts.voiceReplies.before,
        model_responses: [{ model: "custom-voice-v1", provider: "voice" }],
      },
      summary: null,
    });
    segments.push({
      user: [],
      tools,
      assistant: codingAssistant,
      summary: null,
    });
  } else {
    segments.push({
      user: [user],
      tools,
      assistant: codingAssistant,
      summary: null,
    });
  }
  if (opts.voiceReplies?.after) {
    segments.push({
      user: [],
      tools: [],
      assistant: {
        kind: "assistant" as const,
        offset: 12,
        role: "assistant" as const,
        content: opts.voiceReplies.after,
        model_responses: [{ model: "gemini-4-live", provider: "google" }],
      },
      summary: null,
    });
  }
  turn.segments = segments;
  const slices = segments.map((segment, segmentIndex) => ({
    kind: "slice" as const,
    turn,
    segment,
    segmentIndex,
    assistantVisible: true,
  }));
  return {
    kind: "boundary",
    key: "operator:offset:1",
    items: slices,
    slices,
    usageTurns: opts.open ? [] : [turn],
    usagePartial: false,
    operatorAnchored: true,
    leadingAgentMessage: null,
    failOpen: false,
  };
}

test("voiceWorkTaskPreview matches only [voice-work] prefix and leaves typed and [voice] messages untouched", () => {
  expect(voiceWorkTaskPreview(makeBoundary("Fix the bug"))).toBeNull();
  expect(voiceWorkTaskPreview(makeBoundary("[voice] Fix the bug"))).toBeNull();
  expect(
    voiceWorkTaskPreview(makeBoundary("[voice-work]   Run tests\nand lint")),
  ).toBe("Run tests and lint");
  expect(voiceWorkTaskPreview(makeBoundary("[VOICE-WORK] Check logs"))).toBe(
    "Check logs",
  );
});

test("splitVoiceWorkBoundary keeps voice (provider=voice and legacy gemini-4-live) replies outside the fold and computes status labels", () => {
  const b = makeBoundary("[voice-work] Check failing tests", {
    tools: 3,
    codingReply: "Detailed breakdown of 3 tests.",
    voiceReplies: {
      before: "I'll check that now.",
      after: "Done — all 3 tests pass.",
    },
  });
  const split = splitVoiceWorkBoundary(b);
  expect(split.leadingVoiceReplies.map((m) => m.content)).toEqual([
    "I'll check that now.",
  ]);
  expect(split.trailingVoiceReplies.map((m) => m.content)).toEqual([
    "Done — all 3 tests pass.",
  ]);
  expect(split.workBoundary.slices.length).toBe(2);
  expect(voiceWorkStatusLabel(split.workBoundary, true, "")).toBe("Working…");
  expect(voiceWorkStatusLabel(split.workBoundary, false, "")).toBe("3 tools");
  expect(
    voiceWorkStatusLabel(
      makeBoundary("[voice-work] Quick check", { tools: 0 }),
      false,
      "",
    ),
  ).toBe("Done");
});
