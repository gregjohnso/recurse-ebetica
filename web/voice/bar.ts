// Studio #voice-bar strip above #composer (keeping text entry open),
// #voice-options-menu popup (Thinking Min|Low|Med|High, optional Provider
// list, 8 Voices), and ephemeral #voice-thread streaming bubbles keyed by
// server turnId.

import { $ } from "../dom.js";
import {
  CHECK_ICON,
  CHEVRON_DOWN_ICON,
  STOP_ICON,
  VOICE_ICON,
  VOICE_MUTE_ICON,
} from "../icons.js";

const VOICE_STORAGE_KEY = "recurse.voiceName";
const THINKING_STORAGE_KEY = "recurse.voiceThinking";
const PROVIDER_STORAGE_KEY = "recurse.voiceProvider";

export const VOICE_THINKING_LEVELS = [
  { value: "minimal", label: "Min", title: "Minimal thinking" },
  { value: "low", label: "Low", title: "Low thinking" },
  { value: "medium", label: "Med", title: "Medium thinking" },
  { value: "high", label: "High", title: "High thinking" },
] as const;

export type VoiceThinkingLevel =
  (typeof VOICE_THINKING_LEVELS)[number]["value"];

export const DEFAULT_THINKING_LEVEL: VoiceThinkingLevel = "low";

export const DEFAULT_VOICES = [
  "Aoede",
  "Puck",
  "Kore",
  "Charon",
  "Fenrir",
  "Leda",
  "Orus",
  "Zephyr",
];

export interface VoiceProviderStatus {
  id: string;
  label: string;
  model: string;
  available: boolean;
  voices: string[];
  defaultVoice: string;
  thinkingLevels?: VoiceThinkingLevel[];
  defaultThinkingLevel?: VoiceThinkingLevel;
  inputSampleRate: number;
  outputSampleRate: number;
}

export type VoicePhase =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "tool"
  | "error";

export interface VoiceBarCallbacks {
  onToggleCall(): void;
  onEndCall(): void;
  onToggleMute(muted: boolean): void;
  onSettingsChanged(): void;
}

interface StreamingBubble {
  text: string;
  row: HTMLElement;
  textEl: HTMLElement;
}

export interface VoiceBarController {
  setPhase(next: VoicePhase, label?: string): void;
  setMicLevel(level: number): void;
  setCaption(text: string): void;
  appendCaption(role: "user" | "assistant", chunk: string): void;
  clearCaption(): void;
  setMuted(muted: boolean): void;
  setButtonHidden(hidden: boolean): void;
  applyProviders(
    providers: VoiceProviderStatus[],
    defaultProviderId?: string | null,
    fallbackVoices?: string[],
  ): void;
  selectedVoice(): string;
  selectedThinking(): VoiceThinkingLevel;
  selectedProviderId(): string;
  hasMultipleProviders(): boolean;
  inputSampleRate(): number;
  appendStreaming(
    role: "user" | "assistant",
    chunk: string,
    turnId: string | null,
  ): void;
  markAssistantSpace(): void;
  finishStreaming(turnId: string | null, refresh: () => Promise<unknown>): void;
  clearStreaming(): void;
}

export function createVoiceBar(
  btn: HTMLButtonElement,
  shell: HTMLElement,
  callbacks: VoiceBarCallbacks,
): VoiceBarController {
  btn.innerHTML = VOICE_ICON;

  const bar = document.createElement("div");
  bar.id = "voice-bar";
  bar.hidden = true;
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Live voice comms");

  const indicator = document.createElement("span");
  indicator.className = "voice-indicator";
  indicator.setAttribute("aria-hidden", "true");

  const dot = document.createElement("span");
  dot.className = "voice-dot";

  const meter = document.createElement("span");
  meter.className = "voice-meter";
  for (let i = 0; i < 3; i++) {
    const seg = document.createElement("span");
    seg.className = "voice-meter-bar";
    meter.append(seg);
  }
  indicator.append(dot, meter);

  const copy = document.createElement("div");
  copy.className = "voice-copy";
  const statusEl = document.createElement("span");
  statusEl.className = "voice-status";
  statusEl.setAttribute("role", "status");
  statusEl.setAttribute("aria-live", "polite");
  const captionEl = document.createElement("span");
  captionEl.className = "voice-caption";
  copy.append(statusEl, captionEl);

  let selectedThinking: VoiceThinkingLevel = DEFAULT_THINKING_LEVEL;
  try {
    const saved = localStorage.getItem(THINKING_STORAGE_KEY);
    if (saved && VOICE_THINKING_LEVELS.some((t) => t.value === saved)) {
      selectedThinking = saved as VoiceThinkingLevel;
    }
  } catch {}
  let availableThinkingLevels: VoiceThinkingLevel[] = VOICE_THINKING_LEVELS.map(
    (t) => t.value,
  );

  let selectedVoice = "Aoede";
  try {
    const saved = localStorage.getItem(VOICE_STORAGE_KEY);
    if (saved && DEFAULT_VOICES.includes(saved)) selectedVoice = saved;
  } catch {}
  let availableVoices = [...DEFAULT_VOICES];
  let availableProviders: VoiceProviderStatus[] = [];
  let selectedProviderId = "";
  try {
    const saved = localStorage.getItem(PROVIDER_STORAGE_KEY);
    if (saved) selectedProviderId = saved;
  } catch {}

  let muted = false;
  let phase: VoicePhase = "idle";
  let captionRole: "user" | "assistant" | null = null;
  let captionText = "";

  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.className = "voice-action-btn voice-mute-btn";
  muteBtn.title = "Mute microphone";
  muteBtn.setAttribute("aria-label", "Mute microphone");
  muteBtn.innerHTML = VOICE_ICON;

  const actions = document.createElement("div");
  actions.className = "voice-actions";

  const optionsBtn = document.createElement("button");
  optionsBtn.type = "button";
  optionsBtn.className = "voice-options-trigger";
  optionsBtn.setAttribute("aria-haspopup", "dialog");
  optionsBtn.setAttribute("aria-expanded", "false");
  optionsBtn.setAttribute("aria-controls", "voice-options-menu");
  const optionsLabel = document.createElement("span");
  optionsLabel.className = "voice-options-label";
  const optionsChev = document.createElement("span");
  optionsChev.className = "voice-options-chevron";
  optionsChev.setAttribute("aria-hidden", "true");
  optionsChev.innerHTML = CHEVRON_DOWN_ICON;
  optionsBtn.append(optionsLabel, optionsChev);

  const optionsMenu = document.createElement("div");
  optionsMenu.id = "voice-options-menu";
  optionsMenu.className = "menu voice-options-menu";
  optionsMenu.setAttribute("role", "dialog");
  optionsMenu.setAttribute("aria-label", "Voice options");
  optionsMenu.hidden = true;

  const thinkingHeading = document.createElement("div");
  thinkingHeading.className = "voice-menu-heading";
  thinkingHeading.textContent = "Thinking";

  const thinkingSeg = document.createElement("div");
  thinkingSeg.className = "voice-mode-seg voice-thinking-seg";
  thinkingSeg.setAttribute("role", "radiogroup");
  thinkingSeg.setAttribute("aria-label", "Thinking level");

  const providerHeading = document.createElement("div");
  providerHeading.className = "voice-menu-heading";
  providerHeading.textContent = "Provider";
  providerHeading.hidden = true;

  const providerList = document.createElement("div");
  providerList.className = "voice-menu-list";
  providerList.setAttribute("role", "listbox");
  providerList.setAttribute("aria-label", "Voice provider");
  providerList.hidden = true;

  const voiceHeading = document.createElement("div");
  voiceHeading.className = "voice-menu-heading";
  voiceHeading.textContent = "Voice";

  const voiceList = document.createElement("div");
  voiceList.className = "voice-menu-list";
  voiceList.setAttribute("role", "listbox");
  voiceList.setAttribute("aria-label", "Voice");

  optionsMenu.append(
    thinkingHeading,
    thinkingSeg,
    providerHeading,
    providerList,
    voiceHeading,
    voiceList,
  );

  const closeOptionsMenu = () => {
    optionsMenu.hidden = true;
    optionsBtn.setAttribute("aria-expanded", "false");
  };

  const updateOptionsTrigger = () => {
    optionsLabel.textContent = selectedVoice;
    optionsBtn.title = `Voice: ${selectedVoice}`;
    optionsBtn.setAttribute("aria-label", `Voice options (${selectedVoice})`);
  };

  const applyProvider = (provider: VoiceProviderStatus) => {
    selectedProviderId = provider.id;
    availableVoices =
      provider.voices.length > 0 ? [...provider.voices] : [...DEFAULT_VOICES];
    if (!availableVoices.includes(selectedVoice)) {
      selectedVoice =
        provider.defaultVoice && availableVoices.includes(provider.defaultVoice)
          ? provider.defaultVoice
          : availableVoices[0]!;
    }
    availableThinkingLevels = Array.isArray(provider.thinkingLevels)
      ? [...provider.thinkingLevels]
      : VOICE_THINKING_LEVELS.map((t) => t.value);
    if (
      availableThinkingLevels.length > 0 &&
      !availableThinkingLevels.includes(selectedThinking)
    ) {
      selectedThinking =
        provider.defaultThinkingLevel &&
        availableThinkingLevels.includes(provider.defaultThinkingLevel)
          ? provider.defaultThinkingLevel
          : availableThinkingLevels[0]!;
    }
    renderOptionsMenu();
  };

  const renderOptionsMenu = () => {
    updateOptionsTrigger();
    const visibleThinking = VOICE_THINKING_LEVELS.filter((t) =>
      availableThinkingLevels.includes(t.value),
    );
    const showThinking = visibleThinking.length > 0;
    thinkingHeading.hidden = !showThinking;
    thinkingSeg.hidden = !showThinking;
    if (showThinking) {
      thinkingSeg.replaceChildren(
        ...visibleThinking.map(({ value, label, title }) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "voice-mode-btn";
          b.setAttribute("role", "radio");
          b.setAttribute("aria-checked", String(value === selectedThinking));
          b.title = title;
          b.setAttribute("aria-label", title);
          b.textContent = label;
          b.addEventListener("click", () => {
            if (selectedThinking === value) {
              closeOptionsMenu();
              return;
            }
            selectedThinking = value;
            try {
              localStorage.setItem(THINKING_STORAGE_KEY, selectedThinking);
            } catch {}
            renderOptionsMenu();
            closeOptionsMenu();
            callbacks.onSettingsChanged();
          });
          return b;
        }),
      );
    } else {
      thinkingSeg.replaceChildren();
    }

    const showProviders = availableProviders.length > 1;
    providerHeading.hidden = !showProviders;
    providerList.hidden = !showProviders;
    if (showProviders) {
      providerList.replaceChildren(
        ...availableProviders.map((p) => {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "menu-item voice-menu-option";
          b.setAttribute("role", "option");
          b.setAttribute("aria-selected", String(p.id === selectedProviderId));
          const text = document.createElement("span");
          text.textContent = p.label;
          const mark = document.createElement("span");
          mark.className = "voice-menu-check";
          mark.setAttribute("aria-hidden", "true");
          mark.innerHTML = p.id === selectedProviderId ? CHECK_ICON : "";
          b.append(text, mark);
          b.addEventListener("click", () => {
            if (selectedProviderId === p.id) {
              closeOptionsMenu();
              return;
            }
            try {
              localStorage.setItem(PROVIDER_STORAGE_KEY, p.id);
            } catch {}
            applyProvider(p);
            closeOptionsMenu();
            callbacks.onSettingsChanged();
          });
          return b;
        }),
      );
    } else {
      providerList.replaceChildren();
    }

    voiceList.replaceChildren(
      ...availableVoices.map((name) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "menu-item voice-menu-option";
        b.setAttribute("role", "option");
        b.setAttribute("aria-selected", String(name === selectedVoice));
        const text = document.createElement("span");
        text.textContent = name;
        const mark = document.createElement("span");
        mark.className = "voice-menu-check";
        mark.setAttribute("aria-hidden", "true");
        mark.innerHTML = name === selectedVoice ? CHECK_ICON : "";
        b.append(text, mark);
        b.addEventListener("click", () => {
          if (selectedVoice === name) {
            closeOptionsMenu();
            return;
          }
          selectedVoice = name;
          try {
            localStorage.setItem(VOICE_STORAGE_KEY, selectedVoice);
          } catch {}
          renderOptionsMenu();
          closeOptionsMenu();
          callbacks.onSettingsChanged();
        });
        return b;
      }),
    );
  };

  renderOptionsMenu();

  const endBtn = document.createElement("button");
  endBtn.type = "button";
  endBtn.className = "voice-action-btn end";
  endBtn.title = "End voice call";
  endBtn.setAttribute("aria-label", "End voice call");
  endBtn.innerHTML = STOP_ICON;

  actions.append(optionsBtn, endBtn);
  bar.append(muteBtn, indicator, copy, actions);
  shell.prepend(optionsMenu, bar);

  // Ephemeral streaming bubbles mounted in #scroll beneath #messages.
  // Keyed by server turnId and cleared deterministically once refreshConv()
  // finishes loading the persisted turn.
  const scrollContainer = $("#scroll");
  const voiceThread = document.createElement("div");
  voiceThread.id = "voice-thread";
  voiceThread.hidden = true;
  voiceThread.setAttribute("role", "region");
  voiceThread.setAttribute("aria-label", "Live voice streaming turn");
  voiceThread.setAttribute("aria-live", "polite");
  scrollContainer?.append(voiceThread);

  let streamingUser: StreamingBubble | null = null;
  let streamingAssistant: StreamingBubble | null = null;
  let assistantNeedsSpace = false;
  let activeTurnId: string | null = null;
  let localTurnSeq = 0;

  const scrollVoiceIntoView = (force = false) => {
    if (!scrollContainer) return;
    const dist =
      scrollContainer.scrollHeight -
      scrollContainer.scrollTop -
      scrollContainer.clientHeight;
    if (force || dist < 180) {
      scrollContainer.scrollTop = scrollContainer.scrollHeight;
    }
  };

  const voiceWorkingRow = document.createElement("div");
  voiceWorkingRow.className = "voice-working-row";
  voiceWorkingRow.setAttribute("role", "status");
  voiceWorkingRow.hidden = true;
  const voiceWorkingSpinner = document.createElement("span");
  voiceWorkingSpinner.className = "voice-working-spinner";
  voiceWorkingSpinner.setAttribute("aria-hidden", "true");
  const voiceWorkingLabel = document.createElement("span");
  voiceWorkingLabel.className = "voice-working-label";
  voiceWorkingRow.append(voiceWorkingSpinner, voiceWorkingLabel);

  const syncVoiceThreadVisibility = () => {
    const hasContent = Boolean(
      streamingUser || streamingAssistant || !voiceWorkingRow.hidden,
    );
    voiceThread.hidden = !hasContent;
  };

  const updateVoiceWorking = (active: boolean, text: string) => {
    const statusBar = $<HTMLElement>("#status-bar");
    const statusBarVisible = Boolean(
      statusBar && !statusBar.hidden && !statusBar.classList.contains("stale"),
    );
    const show = active && !statusBarVisible;
    voiceWorkingRow.hidden = !show;
    if (show) {
      voiceWorkingLabel.textContent = text || "Working…";
      if (!voiceWorkingRow.isConnected) voiceThread.append(voiceWorkingRow);
      else if (voiceThread.lastElementChild !== voiceWorkingRow) {
        voiceThread.append(voiceWorkingRow);
      }
    }
    syncVoiceThreadVisibility();
    if (show) scrollVoiceIntoView();
  };

  const clearStreaming = () => {
    streamingUser = null;
    streamingAssistant = null;
    assistantNeedsSpace = false;
    activeTurnId = null;
    const keepWorking = !voiceWorkingRow.hidden;
    voiceThread.replaceChildren();
    if (keepWorking) voiceThread.append(voiceWorkingRow);
    syncVoiceThreadVisibility();
  };

  const makeStreamingBubble = (
    role: "user" | "assistant",
    initial: string,
  ): StreamingBubble => {
    const row = document.createElement("div");
    row.className = `msg ${role} voice-live-msg streaming`;
    let textEl: HTMLElement;
    if (role === "user") {
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      bubble.textContent = initial.trim();
      row.append(bubble);
      textEl = bubble;
    } else {
      const content = document.createElement("div");
      content.className = "content";
      const p = document.createElement("p");
      p.textContent = initial.trim();
      content.append(p);
      row.append(content);
      textEl = p;
    }
    return { text: initial, row, textEl };
  };

  const setMicLevel = (level: number) => {
    const active = phase === "listening" && !muted;
    const clamped = active ? Math.min(1, Math.max(0, level)) : 0;
    bar.style.setProperty("--voice-level", clamped.toFixed(3));
    bar.dataset.hearing = clamped > 0.12 ? "1" : "0";
  };

  const setPhase = (next: VoicePhase, label?: string) => {
    phase = next;
    const active = next !== "idle";
    bar.dataset.state = next;
    bar.dataset.muted = muted ? "true" : "false";
    bar.hidden = !active;
    if (next !== "listening") setMicLevel(0);
    btn.classList.toggle("connecting", next === "connecting");
    btn.classList.toggle(
      "active",
      next === "listening" || next === "speaking" || next === "tool",
    );
    btn.setAttribute(
      "aria-pressed",
      String(next !== "idle" && next !== "error"),
    );
    btn.title = next === "idle" ? "Start voice comms" : "End voice comms";
    btn.setAttribute("aria-label", btn.title);
    const resolvedLabel =
      label ||
      (next === "connecting"
        ? "Connecting voice…"
        : next === "listening"
          ? muted
            ? "Muted"
            : "Listening"
          : next === "speaking"
            ? "Speaking"
            : next === "tool"
              ? "Working…"
              : next === "error"
                ? "Voice disconnected"
                : "");
    statusEl.textContent = resolvedLabel;
    updateVoiceWorking(next === "tool", resolvedLabel);
  };

  const setMuted = (next: boolean) => {
    muted = next;
    bar.dataset.muted = muted ? "true" : "false";
    muteBtn.classList.toggle("muted", muted);
    muteBtn.innerHTML = muted ? VOICE_MUTE_ICON : VOICE_ICON;
    muteBtn.title = muted ? "Unmute microphone" : "Mute microphone";
    muteBtn.setAttribute("aria-label", muteBtn.title);
    if (muted) setMicLevel(0);
    if (phase === "listening") setPhase("listening");
  };

  btn.addEventListener("click", () => callbacks.onToggleCall());
  muteBtn.addEventListener("click", () => {
    setMuted(!muted);
    callbacks.onToggleMute(muted);
  });
  optionsBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    const opening = optionsMenu.hidden;
    optionsMenu.hidden = !opening;
    optionsBtn.setAttribute("aria-expanded", String(opening));
    if (opening) renderOptionsMenu();
  });
  document.addEventListener("pointerdown", (event) => {
    if (optionsMenu.hidden) return;
    const target = event.target as Node | null;
    if (target && (optionsMenu.contains(target) || optionsBtn.contains(target)))
      return;
    closeOptionsMenu();
  });
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && !optionsMenu.hidden) {
        event.preventDefault();
        event.stopPropagation();
        closeOptionsMenu();
        optionsBtn.focus({ preventScroll: true });
      }
    },
    true,
  );
  endBtn.addEventListener("click", () => {
    closeOptionsMenu();
    callbacks.onEndCall();
  });

  return {
    setPhase,
    setMicLevel,
    setCaption(text: string) {
      captionRole = null;
      captionText = "";
      captionEl.textContent = text;
    },
    appendCaption(role: "user" | "assistant", chunk: string) {
      if (captionRole !== role) {
        captionRole = role;
        captionText = "";
      }
      const sep =
        captionText &&
        !/\s$/.test(captionText) &&
        !/^\s/.test(chunk) &&
        role === "assistant"
          ? " "
          : "";
      captionText = `${captionText}${sep}${chunk}`.slice(-240);
      const prefix = role === "user" ? "You: " : "Recurse: ";
      captionEl.textContent = `${prefix}${captionText.trim()}`;
    },
    clearCaption() {
      captionRole = null;
      captionText = "";
      captionEl.textContent = "";
    },
    setMuted,
    setButtonHidden(hidden: boolean) {
      btn.hidden = hidden;
    },
    applyProviders(providers, defaultProviderId, fallbackVoices) {
      availableProviders = providers;
      if (providers.length > 0) {
        const matched =
          providers.find((p) => p.id === selectedProviderId) ??
          providers.find((p) => p.id === defaultProviderId) ??
          providers[0]!;
        applyProvider(matched);
      } else if (fallbackVoices && fallbackVoices.length > 0) {
        if (defaultProviderId) selectedProviderId = defaultProviderId;
        availableVoices = [...fallbackVoices];
        renderOptionsMenu();
      }
    },
    selectedVoice: () => selectedVoice,
    selectedThinking: () => selectedThinking,
    selectedProviderId: () => selectedProviderId,
    hasMultipleProviders: () => availableProviders.length > 1,
    inputSampleRate: () => {
      const p = availableProviders.find(
        (item) => item.id === selectedProviderId,
      );
      return p &&
        Number.isFinite(p.inputSampleRate) &&
        p.inputSampleRate >= 8000 &&
        p.inputSampleRate <= 96000
        ? p.inputSampleRate
        : 16000;
    },
    appendStreaming(role, chunk, turnId) {
      if (!chunk) return;
      const key = turnId ?? activeTurnId ?? `local-${++localTurnSeq}`;
      if (activeTurnId !== null && activeTurnId !== key) {
        clearStreaming();
      }
      activeTurnId = key;
      if (role === "user") {
        if (streamingUser) {
          streamingUser.text = `${streamingUser.text}${chunk}`.replace(
            /\s{2,}/g,
            " ",
          );
          streamingUser.textEl.textContent = streamingUser.text.trim();
        } else {
          streamingUser = makeStreamingBubble("user", chunk.trimStart());
          voiceThread.hidden = false;
          voiceThread.append(streamingUser.row);
        }
        scrollVoiceIntoView(true);
        return;
      }
      streamingUser?.row.classList.remove("streaming");
      if (streamingAssistant) {
        const sep =
          assistantNeedsSpace &&
          streamingAssistant.text &&
          !/\s$/.test(streamingAssistant.text) &&
          !/^\s/.test(chunk)
            ? " "
            : "";
        assistantNeedsSpace = false;
        streamingAssistant.text =
          `${streamingAssistant.text}${sep}${chunk}`.replace(/\s{2,}/g, " ");
        streamingAssistant.textEl.textContent = streamingAssistant.text.trim();
      } else {
        assistantNeedsSpace = false;
        streamingAssistant = makeStreamingBubble(
          "assistant",
          chunk.trimStart(),
        );
        voiceThread.hidden = false;
        voiceThread.append(streamingAssistant.row);
      }
      scrollVoiceIntoView();
    },
    markAssistantSpace() {
      assistantNeedsSpace = true;
    },
    finishStreaming(turnId, refresh) {
      const hadBubbles = Boolean(streamingUser || streamingAssistant);
      if (!hadBubbles) {
        void refresh().catch(() => {});
        return;
      }
      streamingUser?.row.classList.remove("streaming");
      streamingAssistant?.row.classList.remove("streaming");
      const targetTurnId = turnId ?? activeTurnId;
      void refresh()
        .catch(() => {})
        .finally(() => {
          if (activeTurnId === targetTurnId) {
            clearStreaming();
            scrollVoiceIntoView();
          }
        });
    },
    clearStreaming,
  };
}
