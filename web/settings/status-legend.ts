// Settings > Agent status: what each sidebar mark and badge means. Marks use
// the sidebar's own SVG glyphs and classes so the legend always matches.
import {
  MESSAGE_ICON,
  SAFETY_OFF_ICON,
  STATUS_RING_STATES,
  statusMarkSvg,
} from "../icons.js";
import { kidsBadge } from "../util.js";

interface Entry {
  /** Primary state key (and optional extra classes like `held`). */
  state?: string;
  held?: boolean;
  unread?: boolean;
  /** Raw badge markup when showing a right-side badge instead of a status mark. */
  badge?: string;
  name: string;
  text: string;
}

const GROUPS: { title: string; entries: Entry[] }[] = [
  {
    title: "Activity",
    entries: [
      {
        state: "running",
        name: "Working",
        text: "Running its own turn (bold spinning arc).",
      },
      {
        state: "working",
        name: "Subagent working",
        text: "Own turn is done; a subagent below it is running (thin spinning arc).",
      },
      {
        state: "waiting",
        name: "Waiting",
        text: "Own turn is done; a background shell it started is still running (bold pulsing ring).",
      },
      {
        state: "waiting-child",
        name: "Subagent waiting",
        text: "Own turn is done; a subagent below it has a background shell running (thin pulsing ring).",
      },
      {
        state: "idle",
        name: "Idle",
        text: "Nothing running.",
      },
    ],
  },
  {
    title: "Unread for you",
    entries: [
      {
        state: "idle",
        unread: true,
        name: "Unread, idle",
        text: "A matched-color center dot and bold title mark unread replies; clears when you open the chat.",
      },
      {
        state: "waiting",
        unread: true,
        name: "Unread while active or waiting",
        text: "The center dot combines with spinning arcs and pulsing rings so activity and unread never overwrite each other.",
      },
    ],
  },
  {
    title: "User-controlled (taken over)",
    entries: [
      {
        state: "taken-over",
        held: true,
        name: "Taken over, idle",
        text: "Under your control: answers only you, doesn't report to its parent, and agents can't delete it.",
      },
      {
        state: "running",
        held: true,
        name: "Taken over, working or waiting",
        text: "The same activity marks in orange (bold for itself, thin for a subagent, center dot when unread).",
      },
    ],
  },
  {
    title: "Stopped & problems",
    entries: [
      {
        state: "interrupted",
        name: "Interrupted",
        text: "Stopped early by you or a server restart. Send a message to continue.",
      },
      {
        state: "interrupting",
        name: "Stopping",
        text: "Stop was pressed; the turn is winding down.",
      },
      {
        state: "error",
        name: "Error",
        text: "The last turn failed. Open it to see the error.",
      },
      {
        state: "deleting",
        name: "Deleting",
        text: "Being removed.",
      },
    ],
  },
  {
    title: "Badges",
    entries: [
      {
        badge: `<span class="badge accent kids">${kidsBadge(3)}</span>`,
        name: "Subagents",
        text: "How many subagents it has.",
      },
      {
        badge: `<span class="badge warn queue-badge"><span>2</span>${MESSAGE_ICON}</span>`,
        name: "Queued messages",
        text: "Messages waiting to be read at its next step.",
      },
      {
        badge: `<span class="safety-off-tag">${SAFETY_OFF_ICON}</span>`,
        name: "Safety review off",
        text: "Its tool calls run without the safety reviewer.",
      },
    ],
  },
];

export function buildStatusLegend(body: HTMLElement): void {
  const host = document.createElement("div");
  host.id = "status-legend";
  for (const group of GROUPS) {
    const section = document.createElement("section");
    section.className = "shortcut-group";
    const title = document.createElement("div");
    title.className = "shortcut-title";
    title.textContent = group.title;
    section.append(title);
    for (const entry of group.entries) {
      const row = document.createElement("div");
      row.className = `agent status-legend-row${entry.unread ? " unread" : ""}`;
      const mark = document.createElement("span");
      mark.className = "status-legend-mark";
      if (entry.badge) mark.innerHTML = entry.badge;
      else {
        const key = entry.state ?? "idle";
        const state = document.createElement("span");
        state.className = `agent-state ${key}${entry.held ? " held" : ""}${entry.unread ? " unread" : ""}`;
        const inner = document.createElement("span");
        inner.className = "state-mark";
        inner.innerHTML = statusMarkSvg(key);
        if (entry.unread && STATUS_RING_STATES.has(key)) {
          const dot = document.createElement("span");
          dot.className = "state-dot";
          inner.append(dot);
        }
        state.append(inner);
        mark.append(state);
      }
      const name = document.createElement("span");
      name.className = "status-legend-name";
      name.textContent = entry.name;
      const text = document.createElement("span");
      text.className = "status-legend-text";
      text.textContent = entry.text;
      row.append(mark, name, text);
      section.append(row);
    }
    host.append(section);
  }
  body.append(host);
}
