// Pure helpers for folding Live Mode [voice-work] background turns while
// keeping spoken Live Mode assistant replies visible outside the fold.
import {
  boundarySummary,
  type ActivityBoundary,
  type ActivitySlice,
} from "./activity-boundary.js";
import { isAgentActivityMessage, userBodyText } from "./turn-view.js";
import type { MessageEntry } from "../types.js";

const VOICE_WORK_PREFIX_RE = /^\[voice-work\]\s+/i;

function isVoiceAssistantEntry(
  entry: MessageEntry | null | undefined,
): boolean {
  return Boolean(
    entry?.model_responses?.length &&
    entry.model_responses.every(
      (res) => res.provider === "voice" || res.model === "gemini-4-live",
    ),
  );
}

export function voiceWorkTaskPreview(
  boundary: ActivityBoundary,
): string | null {
  if (boundary.wakeTurns) return null;
  const firstUser = boundary.slices
    .flatMap((slice) => slice.segment.user)
    .find((entry) => !isAgentActivityMessage(entry));
  if (!firstUser) return null;
  const body = userBodyText(firstUser).trim();
  if (!VOICE_WORK_PREFIX_RE.test(body)) return null;
  const stripped = body
    .replace(VOICE_WORK_PREFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || "Background task";
}

export function splitVoiceWorkBoundary(boundary: ActivityBoundary): {
  workBoundary: ActivityBoundary;
  leadingVoiceReplies: MessageEntry[];
  trailingVoiceReplies: MessageEntry[];
} {
  const leadingVoiceReplies: MessageEntry[] = [];
  const trailingVoiceReplies: MessageEntry[] = [];
  const voiceSlices = new Set<ActivitySlice>();
  let seenCodingWork = false;
  for (const slice of boundary.slices) {
    const isVoiceOnly =
      slice.segment.user.length === 0 &&
      slice.segment.tools.length === 0 &&
      isVoiceAssistantEntry(slice.segment.assistant);
    if (isVoiceOnly && slice.segment.assistant) {
      voiceSlices.add(slice);
      if (seenCodingWork) trailingVoiceReplies.push(slice.segment.assistant);
      else leadingVoiceReplies.push(slice.segment.assistant);
    } else if (
      slice.segment.tools.length > 0 ||
      (slice.segment.assistant &&
        !isVoiceAssistantEntry(slice.segment.assistant))
    ) {
      seenCodingWork = true;
    }
  }
  if (!voiceSlices.size) {
    return {
      workBoundary: boundary,
      leadingVoiceReplies,
      trailingVoiceReplies,
    };
  }
  return {
    workBoundary: {
      ...boundary,
      items: boundary.items.filter(
        (item) => item.kind !== "slice" || !voiceSlices.has(item),
      ),
      slices: boundary.slices.filter((slice) => !voiceSlices.has(slice)),
    },
    leadingVoiceReplies,
    trailingVoiceReplies,
  };
}

export function voiceWorkStatusLabel(
  boundary: ActivityBoundary,
  running: boolean,
  outcome: string,
): string {
  if (running) return "Working…";
  if (outcome) return outcome;
  const listedTools = boundary.slices.reduce(
    (sum, slice) =>
      sum +
      slice.segment.tools.filter((entry) => entry.status !== "truncated")
        .length,
    0,
  );
  const toolCount = Math.max(
    listedTools,
    boundarySummary(boundary).summary?.tools ?? 0,
  );
  return toolCount > 0
    ? `${toolCount} ${toolCount === 1 ? "tool" : "tools"}`
    : "Done";
}
