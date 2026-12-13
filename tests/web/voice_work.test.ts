import { expect, test } from "bun:test";
import { rowsToTurns } from "../../web/row-thread-state/row-thread.js";
import type { ViewBlock } from "../../web/row-thread-state/view-blocks.js";
import {
  activityBlocks,
  type ActivityBoundary,
} from "../../web/thread-render/activity-boundary.js";
import {
  splitVoiceWorkBoundary,
  voiceWorkStatusLabel,
  voiceWorkTaskPreview,
} from "../../web/thread-render/voice-work.js";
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

test("rowsToTurns keeps voice assistant notes out of coding tool segments so they stay visible outside [voice-work] folds", () => {
  const row = (over: Partial<ViewBlock> & { id: string }): ViewBlock => ({
    kind: "text",
    role: "user",
    text: "",
    origin: "operator",
    name: null,
    args: "",
    result: null,
    result_truncated: false,
    live: false,
    ...over,
  });

  const turns = rowsToTurns([
    row({
      id: "1",
      role: "user",
      text: "[voice-work] Run bun test",
      offset: 1,
    }),
    row({
      id: "2",
      role: "assistant",
      text: "",
      offset: 2,
      stop_reason: "toolUse",
      model_response: { provider: "anthropic", model: "claude-opus-4-6" },
    }),
    row({
      id: "3",
      kind: "tool_call",
      role: "tool",
      name: "bash",
      input: "bun test",
      offset: 3,
      stat: { kind: "shell" },
    }),
    row({
      id: "4",
      role: "assistant",
      text: "On it — running tests now.",
      offset: 4,
      model_response: { provider: "voice", model: "gemini-4-live" },
    }),
    row({
      id: "5",
      role: "assistant",
      text: "All 14 tests passed.",
      offset: 5,
      model_response: { provider: "anthropic", model: "claude-opus-4-6" },
    }),
    row({
      id: "6",
      role: "assistant",
      text: "Done — all 14 tests passed.",
      offset: 6,
      model_response: { provider: "google", model: "gemini-4-live" },
    }),
  ]);

  expect(turns).toHaveLength(1);
  const voiceSegments = turns[0]!.segments.filter(
    (s) =>
      s.assistant?.content === "On it — running tests now." ||
      s.assistant?.content === "Done — all 14 tests passed.",
  );
  expect(voiceSegments).toHaveLength(2);
  for (const seg of voiceSegments) {
    expect(seg.tools).toEqual([]);
  }

  const blocks = activityBlocks(turns);
  const boundary = blocks.find(
    (b): b is ActivityBoundary => b.kind === "boundary",
  )!;
  expect(voiceWorkTaskPreview(boundary)).toBe("Run bun test");
  const split = splitVoiceWorkBoundary(boundary);
  expect(split.trailingVoiceReplies.map((m) => m.content)).toEqual([
    "On it — running tests now.",
    "Done — all 14 tests passed.",
  ]);

  const preToolTurns = rowsToTurns([
    row({
      id: "10",
      role: "user",
      text: "[voice-work] Check logs",
      offset: 10,
    }),
    row({
      id: "11",
      role: "assistant",
      text: "",
      offset: 11,
      stop_reason: "toolUse",
      model_response: { provider: "anthropic", model: "claude-opus-4-6" },
    }),
    row({
      id: "12",
      role: "assistant",
      text: "Checking the logs now.",
      offset: 12,
      model_response: { provider: "voice", model: "gemini-4-live" },
    }),
  ]);
  expect(preToolTurns[0]!.segments).toHaveLength(2);
  expect(preToolTurns[0]!.segments[1]!.tools).toEqual([]);
  expect(preToolTurns[0]!.segments[1]!.assistant?.content).toBe(
    "Checking the logs now.",
  );
  expect(preToolTurns[0]!.segments[1]!.assistant?.model_responses).toEqual([
    { provider: "voice", model: "gemini-4-live" },
  ]);
});
