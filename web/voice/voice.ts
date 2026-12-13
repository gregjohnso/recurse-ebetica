// Live voice comms client: streams Int16 PCM mic audio over /api/voice/ws,
// plays provider PCM responses at their reported sample rate with instant
// barge-in, and renders a compact status/caption bar above the composer.
import { $ } from "../dom.js";
import { refreshConv } from "../conversation/index.js";
import { DRAFT, embedded, state } from "../state.js";
import {
  CHECK_ICON,
  CHEVRON_DOWN_ICON,
  STOP_ICON,
  VOICE_ICON,
  VOICE_MUTE_ICON,
} from "../icons.js";
import { createAmbientBed, type AmbientController } from "./ambient.js";

const INPUT_SAMPLE_RATE = 16000;
const OUTPUT_SAMPLE_RATE = 24000;
const VOICE_STORAGE_KEY = "recurse.voiceName";
const MODE_STORAGE_KEY = "recurse.voiceMode";
const THINKING_STORAGE_KEY = "recurse.voiceThinking";
const PROVIDER_STORAGE_KEY = "recurse.voiceProvider";
const RECONNECT_BACKOFF_MS = [1000, 2000, 4000] as const;
const AMBIENT_START_DELAY_MS = 1200;
const USER_SPEECH_AMBIENT_SUPPRESS_MS = 2500;
const RES_WINDOW_SEC = 0.65;
const RES_SPEAKER_ACTIVE_RMS = 0.006;
const RES_BARGE_IN_RATIO = 1.35;
const RES_BARGE_IN_FLOOR = 0.045;
const RES_BARGE_IN_FRAMES = 2;
const RES_DUCK_GAIN = 0.0;
const BUILDING_ACTIVITY_RE =
  /\b(?:command|build|running|editing|writing|patching)\b/i;
const VOICE_MODES = [
  { value: "relay", label: "Relay" },
  { value: "live", label: "Live" },
] as const;
type VoiceMode = (typeof VOICE_MODES)[number]["value"];
const VOICE_THINKING_LEVELS = [
  { value: "minimal", label: "Min", title: "Minimal thinking" },
  { value: "low", label: "Low", title: "Low thinking" },
  { value: "medium", label: "Med", title: "Medium thinking" },
  { value: "high", label: "High", title: "High thinking" },
] as const;
type VoiceThinkingLevel = (typeof VOICE_THINKING_LEVELS)[number]["value"];
const DEFAULT_THINKING_LEVEL: VoiceThinkingLevel = "low";
const DEFAULT_VOICES = [
  "Aoede",
  "Puck",
  "Kore",
  "Charon",
  "Fenrir",
  "Leda",
  "Orus",
  "Zephyr",
];

const WORKLET_CODE = `
// Full-duplex PCM capture with an inline NLMS acoustic echo canceller (AEC)
// and double-talk detector. Receives exact 16 kHz playback reference samples
// via port.postMessage and subtracts correlated speaker echo without muting
// near-end speech (barge-in stays active).
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = [];
    this._len = 0;
    this._target = 2048;
    // 256-tap NLMS filter (~5.3ms at 48kHz / ~16ms at 16kHz) + ring buffer
    // to absorb ~40ms of OS audio pipeline latency.
    this._taps = 256;
    this._w = new Float32Array(this._taps);
    this._x = new Float32Array(this._taps);
    this._refRing = new Float32Array(8192);
    this._refW = 0;
    this._refR = 0;
    this._refCount = 0;
    this._mu = 0.25;
    this._eps = 1e-4;
    this._micEnergy = 0;
    this._refEnergy = 0;
    // Gentle RMS noise-floor gate with 400ms hold so room hum never triggers
    // phantom transcripts while normal speech and barge-in pass instantaneously.
    this._gateThreshold = 0.008;
    this._gateHoldSamples = 0;
    this.port.onmessage = (ev) => {
      const ref = ev.data;
      if (!(ref instanceof Float32Array)) return;
      for (let i = 0; i < ref.length; i++) {
        this._refRing[this._refW] = ref[i];
        this._refW = (this._refW + 1) & 8191;
        if (this._refCount < 8192) this._refCount++;
        else this._refR = (this._refR + 1) & 8191;
      }
    };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !ch.length) return true;
    const out = new Float32Array(ch.length);
    const taps = this._taps;
    const w = this._w;
    const x = this._x;
    const hasRef = this._refCount > 0;
    for (let i = 0; i < ch.length; i++) {
      const mic = ch[i];
      let ref = 0;
      if (this._refCount > 0) {
        ref = this._refRing[this._refR];
        this._refR = (this._refR + 1) & 8191;
        this._refCount--;
      }
      if (!hasRef && this._refEnergy < 1e-6) {
        out[i] = mic;
        continue;
      }
      // Shift reference delay line
      for (let k = taps - 1; k > 0; k--) x[k] = x[k - 1];
      x[0] = ref;
      let yHat = 0;
      let norm = this._eps;
      for (let k = 0; k < taps; k++) {
        const xv = x[k];
        yHat += w[k] * xv;
        norm += xv * xv;
      }
      const err = mic - yHat;
      // Exponential energy trackers for double-talk detection
      this._micEnergy = 0.995 * this._micEnergy + 0.005 * mic * mic;
      this._refEnergy = 0.995 * this._refEnergy + 0.005 * ref * ref;
      // Freeze adaptation during strong near-end double-talk so user speech is never cancelled
      const nearEndTalking = this._micEnergy > this._refEnergy * 1.8 + 1e-4;
      if (!nearEndTalking && this._refEnergy > 1e-6) {
        const step = (this._mu * err) / norm;
        for (let k = 0; k < taps; k++) {
          w[k] = Math.max(-2, Math.min(2, w[k] + step * x[k]));
        }
      }
      out[i] = err;
    }
    let sumSq = 0;
    for (let i = 0; i < out.length; i++) sumSq += out[i] * out[i];
    const rms = Math.sqrt(sumSq / out.length);
    if (rms > this._gateThreshold) {
      this._gateHoldSamples = Math.round(sampleRate * 0.4);
    } else if (this._gateHoldSamples > 0) {
      this._gateHoldSamples = Math.max(0, this._gateHoldSamples - out.length);
    } else {
      out.fill(0);
    }
    this._buf.push(out);
    this._len += out.length;
    if (this._len >= this._target) {
      const merged = new Float32Array(this._len);
      let off = 0;
      for (const part of this._buf) {
        merged.set(part, off);
        off += part.length;
      }
      this._buf = [];
      this._len = 0;
      this.port.postMessage(merged, [merged.buffer]);
    }
    return true;
  }
}
registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
`;

function resampleFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate) return new Float32Array(input);
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const lo = Math.floor(pos);
    const hi = Math.min(input.length - 1, lo + 1);
    const frac = pos - lo;
    out[i] = input[lo]! * (1 - frac) + input[hi]! * frac;
  }
  return out;
}

function downsampleToFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate) return new Float32Array(input);
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j]!;
      count++;
    }
    out[i] = count ? sum / count : 0;
  }
  return out;
}

function float32ToInt16WithRamp(
  input: Float32Array,
  startGain: number,
  endGain: number,
): Int16Array {
  const out = new Int16Array(input.length);
  const denom = Math.max(1, input.length - 1);
  const delta = endGain - startGain;
  for (let i = 0; i < input.length; i++) {
    const g = startGain + (delta * i) / denom;
    const s = Math.max(-1, Math.min(1, input[i]! * g));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

function base64ToInt16(b64: string): Int16Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

interface VoiceProviderStatus {
  id: string;
  label: string;
  model: string;
  available: boolean;
  voices: string[];
  defaultVoice: string;
  modes: VoiceMode[];
  thinkingLevels?: VoiceThinkingLevel[];
  defaultThinkingLevel?: VoiceThinkingLevel;
  inputSampleRate: number;
  outputSampleRate: number;
}

type VoicePhase =
  | "idle"
  | "connecting"
  | "listening"
  | "speaking"
  | "tool"
  | "error";

export function installVoiceComms(): void {
  if (embedded) return;
  const btn = $<HTMLButtonElement>("#voice-btn");
  const shell = $("#composer-shell");
  const composer = $("#composer");
  if (!btn || !shell) return;

  btn.innerHTML = VOICE_ICON;

  const bar = document.createElement("div");
  bar.id = "voice-bar";
  bar.hidden = true;
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "Live voice comms");

  const dot = document.createElement("span");
  dot.className = "voice-dot";
  dot.setAttribute("aria-hidden", "true");

  const copy = document.createElement("div");
  copy.className = "voice-copy";
  const statusEl = document.createElement("span");
  statusEl.className = "voice-status";
  statusEl.setAttribute("role", "status");
  statusEl.setAttribute("aria-live", "polite");
  const captionEl = document.createElement("span");
  captionEl.className = "voice-caption";
  copy.append(statusEl, captionEl);

  let selectedMode: VoiceMode = "relay";
  try {
    const savedMode = localStorage.getItem(MODE_STORAGE_KEY);
    if (savedMode === "relay" || savedMode === "live") selectedMode = savedMode;
  } catch {}

  let selectedThinking: VoiceThinkingLevel = DEFAULT_THINKING_LEVEL;
  try {
    const savedThinking = localStorage.getItem(THINKING_STORAGE_KEY);
    if (
      savedThinking &&
      VOICE_THINKING_LEVELS.some((t) => t.value === savedThinking)
    ) {
      selectedThinking = savedThinking as VoiceThinkingLevel;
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
  let availableModes: VoiceMode[] = ["relay", "live"];
  let availableProviders: VoiceProviderStatus[] = [];
  let selectedProviderId = "";
  try {
    const savedProvider = localStorage.getItem(PROVIDER_STORAGE_KEY);
    if (savedProvider) selectedProviderId = savedProvider;
  } catch {}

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

  const modeSeg = document.createElement("div");
  modeSeg.className = "voice-mode-seg";
  modeSeg.setAttribute("role", "radiogroup");
  modeSeg.setAttribute("aria-label", "Voice mode");

  const thinkingHeading = document.createElement("div");
  thinkingHeading.className = "voice-menu-heading";
  thinkingHeading.textContent = "Thinking";

  const thinkingSeg = document.createElement("div");
  thinkingSeg.className = "voice-mode-seg voice-thinking-seg";
  thinkingSeg.setAttribute("role", "radiogroup");
  thinkingSeg.setAttribute("aria-label", "Live thinking level");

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
    modeSeg,
    thinkingHeading,
    thinkingSeg,
    providerHeading,
    providerList,
    voiceHeading,
    voiceList,
  );

  const updateOptionsTrigger = () => {
    const modeLabel =
      VOICE_MODES.find((m) => m.value === selectedMode)?.label ?? "Relay";
    const modeSpan = document.createElement("span");
    modeSpan.className = "voice-options-mode";
    modeSpan.textContent = `${modeLabel} · `;
    const nameSpan = document.createElement("span");
    nameSpan.className = "voice-options-voice";
    nameSpan.textContent = selectedVoice;
    optionsLabel.replaceChildren(modeSpan, nameSpan);
    optionsBtn.title = `Voice: ${modeLabel} · ${selectedVoice}`;
    optionsBtn.setAttribute(
      "aria-label",
      `Voice options (${modeLabel}, ${selectedVoice})`,
    );
  };

  const closeOptionsMenu = () => {
    optionsMenu.hidden = true;
    optionsBtn.setAttribute("aria-expanded", "false");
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
    availableModes =
      provider.modes.length > 0 ? [...provider.modes] : ["relay", "live"];
    if (!availableModes.includes(selectedMode)) {
      selectedMode = availableModes[0]!;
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
    const visibleModes = VOICE_MODES.filter((m) =>
      availableModes.includes(m.value),
    );
    modeSeg.replaceChildren(
      ...visibleModes.map(({ value, label }) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "voice-mode-btn";
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(value === selectedMode));
        b.textContent = label;
        b.addEventListener("click", () => {
          if (selectedMode === value) return;
          selectedMode = value;
          try {
            localStorage.setItem(MODE_STORAGE_KEY, selectedMode);
          } catch {}
          renderOptionsMenu();
          closeOptionsMenu();
          if (phase !== "idle" && phase !== "error") {
            teardown(false);
            void start();
          }
        });
        return b;
      }),
    );
    const visibleThinking = VOICE_THINKING_LEVELS.filter((t) =>
      availableThinkingLevels.includes(t.value),
    );
    const showThinking = selectedMode === "live" && visibleThinking.length > 0;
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
            if (phase !== "idle" && phase !== "error") {
              teardown(false);
              void start();
            }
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
            if (phase !== "idle" && phase !== "error") {
              teardown(false);
              void start();
            }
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
          if (phase !== "idle" && phase !== "error") {
            teardown(false);
            void start();
          }
        });
        return b;
      }),
    );
  };

  const fillVoices = (names: string[]) => {
    availableVoices = [...names];
    renderOptionsMenu();
  };
  fillVoices(DEFAULT_VOICES);

  const endBtn = document.createElement("button");
  endBtn.type = "button";
  endBtn.className = "voice-action-btn end";
  endBtn.title = "End voice call";
  endBtn.setAttribute("aria-label", "End voice call");
  endBtn.innerHTML = STOP_ICON;

  actions.append(optionsBtn, endBtn);
  bar.append(muteBtn, dot, copy, actions);
  shell.prepend(optionsMenu, bar);

  // Ephemeral streaming-only Live Mode bubbles mounted in #scroll right after
  // #messages. Completed turns persist as real chronological entries in
  // #messages; this container only shows words mid-sentence and clears once
  // the persisted entries land.
  interface StreamingBubble {
    text: string;
    row: HTMLElement;
    textEl: HTMLElement;
  }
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
  let streamingTurnGen = 0;
  let awaitingPersistGen: number | null = null;
  let clearFallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const activeAgentId = (): string =>
    state.selectedId && state.selectedId !== DRAFT ? state.selectedId : "";

  const clearFallback = () => {
    if (clearFallbackTimer) {
      clearTimeout(clearFallbackTimer);
      clearFallbackTimer = null;
    }
  };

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

  const clearStreamingTurn = () => {
    clearFallback();
    streamingUser = null;
    streamingAssistant = null;
    assistantNeedsSpace = false;
    awaitingPersistGen = null;
    voiceThread.hidden = true;
    voiceThread.replaceChildren();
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

  const appendStreamingChunk = (role: "user" | "assistant", chunk: string) => {
    if (selectedMode !== "live" || !chunk) return;
    const cid = boundCid || activeAgentId();
    if (!cid || cid !== activeAgentId()) return;
    if (awaitingPersistGen !== null) {
      clearStreamingTurn();
    }
    streamingTurnGen++;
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
    if (streamingUser) {
      streamingUser.row.classList.remove("streaming");
    }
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
      streamingAssistant = makeStreamingBubble("assistant", chunk.trimStart());
      voiceThread.hidden = false;
      voiceThread.append(streamingAssistant.row);
    }
    scrollVoiceIntoView();
  };

  const finishStreamingTurn = () => {
    if (selectedMode !== "live") return;
    const hadBubbles = Boolean(streamingUser || streamingAssistant);
    if (!hadBubbles) {
      void refreshConv().catch(() => {});
      return;
    }
    streamingUser?.row.classList.remove("streaming");
    streamingAssistant?.row.classList.remove("streaming");
    const gen = streamingTurnGen;
    awaitingPersistGen = gen;
    clearFallback();
    clearFallbackTimer = setTimeout(() => {
      clearFallbackTimer = null;
      if (streamingTurnGen === gen) clearStreamingTurn();
    }, 1500);
    void refreshConv()
      .catch(() => {})
      .finally(() => {
        if (streamingTurnGen === gen) {
          clearStreamingTurn();
          scrollVoiceIntoView();
        }
      });
  };

  const messagesContainer = $("#messages");
  if (messagesContainer) {
    new MutationObserver(() => {
      if (
        awaitingPersistGen !== null &&
        awaitingPersistGen === streamingTurnGen
      ) {
        clearStreamingTurn();
      }
    }).observe(messagesContainer, { childList: true });
  }

  let phase: VoicePhase = "idle";
  let muted = false;
  let userClosing = false;
  let fatalError = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let ws: WebSocket | null = null;
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let playBus: GainNode | null = null;
  let mediaDest: MediaStreamAudioDestinationNode | null = null;
  let loopbackSendPc: RTCPeerConnection | null = null;
  let loopbackRecvPc: RTCPeerConnection | null = null;
  let audioEl: HTMLAudioElement | null = null;
  let captureNode: AudioNode | null = null;
  let workletPort: MessagePort | null = null;
  let silentGain: GainNode | null = null;
  let workletUrl: string | null = null;
  let ambient: AmbientController | null = null;
  let ambientDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let ambientActive = false;
  let pendingAmbientMode: "thinking" | "building" = "thinking";
  let lastUserSpeechAt = 0;
  let nextPlayTime = 0;
  let resGain = 1.0;
  let bargeInStreak = 0;
  const speakerRmsRing: Array<{
    startSec: number;
    endSec: number;
    rms: number;
  }> = [];
  const activeSources = new Set<AudioBufferSourceNode>();
  let captionRole: "user" | "assistant" | null = null;
  let captionText = "";

  const clearReconnectTimer = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const clearAmbientDelay = () => {
    if (ambientDelayTimer) {
      clearTimeout(ambientDelayTimer);
      ambientDelayTimer = null;
    }
  };

  const fadeOutAmbient = () => {
    clearAmbientDelay();
    ambientActive = false;
    ambient?.setMode("off");
  };

  const requestAmbient = (mode: "thinking" | "building") => {
    if (Date.now() - lastUserSpeechAt < USER_SPEECH_AMBIENT_SUPPRESS_MS) return;
    pendingAmbientMode = mode;
    if (ambientActive) {
      ambient?.setMode(mode);
      return;
    }
    if (ambientDelayTimer) return;
    ambientDelayTimer = setTimeout(() => {
      ambientDelayTimer = null;
      if (
        phase === "tool" &&
        Date.now() - lastUserSpeechAt >= USER_SPEECH_AMBIENT_SUPPRESS_MS
      ) {
        ambientActive = true;
        ambient?.setMode(pendingAmbientMode);
      }
    }, AMBIENT_START_DELAY_MS);
  };

  const setPhase = (next: VoicePhase, label?: string) => {
    phase = next;
    if (next !== "tool") fadeOutAmbient();
    const active = next !== "idle";
    bar.dataset.state = next;
    bar.hidden = !active;
    if (composer) {
      composer.hidden = active;
      if (!active) {
        // Restore textarea natural height cleanly after returning from hidden
        // (iOS Safari can leave textarea height collapsed if resized while hidden).
        const input = $<HTMLTextAreaElement>("#input");
        if (input) {
          input.style.height = "";
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    }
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
    if (label) {
      statusEl.textContent = label;
    } else {
      statusEl.textContent =
        next === "connecting"
          ? "Connecting voice…"
          : next === "listening"
            ? muted
              ? "Muted"
              : "Listening"
            : next === "speaking"
              ? "Speaking"
              : next === "tool"
                ? "Talking to agent…"
                : next === "error"
                  ? "Voice disconnected"
                  : "";
    }
  };

  const playReceiptChime = () => {
    if (!audioCtx || !playBus) return;
    try {
      if (audioCtx.state === "suspended") void audioCtx.resume();
      const now = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(680, now + 0.065);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.exponentialRampToValueAtTime(0.05, now + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.085);
      osc.connect(gain);
      gain.connect(playBus);
      osc.start(now);
      osc.stop(now + 0.09);
    } catch {}
  };

  const recordSpeakerEnvelope = (
    chan: Float32Array,
    startSec: number,
    sampleRateHz: number,
  ) => {
    const blockSamples = Math.max(1, Math.round(sampleRateHz * 0.04));
    for (let off = 0; off < chan.length; off += blockSamples) {
      const end = Math.min(chan.length, off + blockSamples);
      let sumSq = 0;
      for (let i = off; i < end; i++) {
        const v = chan[i]!;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / (end - off));
      speakerRmsRing.push({
        startSec: startSec + off / sampleRateHz,
        endSec: startSec + end / sampleRateHz,
        rms,
      });
    }
    if (audioCtx) {
      const cutoff = audioCtx.currentTime - RES_WINDOW_SEC - 0.1;
      while (speakerRmsRing.length > 0 && speakerRmsRing[0]!.endSec < cutoff) {
        speakerRmsRing.shift();
      }
    }
  };

  const peakSpeakerRms = (fromSec: number, toSec: number): number => {
    let peak = 0;
    while (
      speakerRmsRing.length > 0 &&
      speakerRmsRing[0]!.endSec < fromSec - 0.1
    ) {
      speakerRmsRing.shift();
    }
    for (const entry of speakerRmsRing) {
      if (entry.endSec >= fromSec && entry.startSec <= toSec) {
        if (entry.rms > peak) peak = entry.rms;
      }
    }
    return peak;
  };

  const stopPlayback = () => {
    fadeOutAmbient();
    speakerRmsRing.length = 0;
    resGain = 1.0;
    bargeInStreak = 0;
    for (const src of activeSources) {
      try {
        src.stop();
      } catch {}
    }
    activeSources.clear();
    nextPlayTime = 0;
  };

  const playPcmChunk = (b64: string, sampleRate?: number) => {
    if (!audioCtx || !playBus) return;
    if (audioCtx.state === "suspended") void audioCtx.resume();
    const pcm = base64ToInt16(b64);
    if (!pcm.length) return;
    const rate =
      typeof sampleRate === "number" &&
      Number.isFinite(sampleRate) &&
      sampleRate >= 8000 &&
      sampleRate <= 96000
        ? sampleRate
        : OUTPUT_SAMPLE_RATE;
    const buffer = audioCtx.createBuffer(1, pcm.length, rate);
    const chan = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) chan[i] = pcm[i]! / 32768;
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(playBus);
    // Feed exact reference samples (resampled to AudioContext rate) into the
    // NLMS AEC worklet so correlated speaker echo is cancelled while preserving
    // full-duplex barge-in.
    if (workletPort) {
      const ref = resampleFloat32(chan, rate, audioCtx.sampleRate);
      workletPort.postMessage(ref, [ref.buffer]);
    }
    const now = audioCtx.currentTime;
    const startAt = Math.max(now + 0.015, nextPlayTime);
    nextPlayTime = startAt + buffer.duration;
    recordSpeakerEnvelope(chan, startAt, rate);
    activeSources.add(src);
    src.onended = () => {
      activeSources.delete(src);
      if (activeSources.size === 0 && phase === "speaking") {
        setPhase("listening");
      }
    };
    src.start(startAt);
    if (phase !== "speaking") setPhase("speaking");
  };

  const releaseAudioElement = () => {
    if (loopbackSendPc) {
      try {
        loopbackSendPc.close();
      } catch {}
      loopbackSendPc = null;
    }
    if (loopbackRecvPc) {
      try {
        loopbackRecvPc.close();
      } catch {}
      loopbackRecvPc = null;
    }
    if (audioEl) {
      try {
        audioEl.pause();
        audioEl.srcObject = null;
        audioEl.remove();
      } catch {}
      audioEl = null;
    }
    mediaDest = null;
  };

  // Route Web Audio playback through a local loopback RTCPeerConnection into
  // the <audio> sink so Chromium's WebRTC AEC3 (crbug.com/687574) and WebKit's
  // VPIO receive the exact playback reference signal for hardware echo
  // cancellation. Falls back to the direct MediaStream if loopback fails.
  const attachLoopbackAec = async (
    el: HTMLAudioElement,
    destStream: MediaStream,
  ): Promise<void> => {
    if (typeof RTCPeerConnection !== "function") return;
    const track = destStream.getAudioTracks()[0];
    if (!track) return;
    let pc1: RTCPeerConnection | null = null;
    let pc2: RTCPeerConnection | null = null;
    try {
      pc1 = new RTCPeerConnection();
      pc2 = new RTCPeerConnection();
      loopbackSendPc = pc1;
      loopbackRecvPc = pc2;
      pc1.onicecandidate = (e) => {
        if (e.candidate && pc2 && pc2.signalingState !== "closed") {
          void pc2.addIceCandidate(e.candidate).catch(() => {});
        }
      };
      pc2.onicecandidate = (e) => {
        if (e.candidate && pc1 && pc1.signalingState !== "closed") {
          void pc1.addIceCandidate(e.candidate).catch(() => {});
        }
      };
      const remoteStream = new Promise<MediaStream>((resolve) => {
        pc2!.ontrack = (ev) => {
          const s = ev.streams[0] ?? new MediaStream([ev.track]);
          resolve(s);
        };
      });
      pc1.addTrack(track, destStream);
      const offer = await pc1.createOffer();
      if (audioEl !== el || userClosing) {
        pc1.close();
        pc2.close();
        return;
      }
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
      const streamOut = await Promise.race([
        remoteStream,
        new Promise<null>((r) => setTimeout(() => r(null), 1500)),
      ]);
      if (!streamOut || audioEl !== el || userClosing) {
        if (loopbackSendPc === pc1) loopbackSendPc = null;
        if (loopbackRecvPc === pc2) loopbackRecvPc = null;
        pc1.close();
        pc2.close();
        return;
      }
      el.srcObject = streamOut;
      await el.play().catch(() => {});
    } catch {
      if (pc1) {
        try {
          pc1.close();
        } catch {}
        if (loopbackSendPc === pc1) loopbackSendPc = null;
      }
      if (pc2) {
        try {
          pc2.close();
        } catch {}
        if (loopbackRecvPc === pc2) loopbackRecvPc = null;
      }
    }
  };

  const fallbackToDirectDestination = () => {
    if (!audioCtx || !playBus) return;
    try {
      playBus.disconnect();
      playBus.connect(audioCtx.destination);
    } catch {}
    releaseAudioElement();
  };

  const teardown = (keepError = false) => {
    userClosing = !keepError;
    reconnectAttempt = 0;
    clearReconnectTimer();
    clearAmbientDelay();
    ambientActive = false;
    lastUserSpeechAt = 0;
    clearStreamingTurn();
    stopPlayback();
    if (ambient) {
      ambient.destroy();
      ambient = null;
    }
    if (ws) {
      const sock = ws;
      ws = null;
      try {
        if (
          sock.readyState === WebSocket.OPEN ||
          sock.readyState === WebSocket.CONNECTING
        ) {
          sock.close(1000, "hangup");
        }
      } catch {}
    }
    if (captureNode) {
      try {
        captureNode.disconnect();
      } catch {}
      captureNode = null;
    }
    workletPort = null;
    if (silentGain) {
      try {
        silentGain.disconnect();
      } catch {}
      silentGain = null;
    }
    if (playBus) {
      try {
        playBus.disconnect();
      } catch {}
      playBus = null;
    }
    releaseAudioElement();
    if (stream) {
      for (const t of stream.getTracks()) t.stop();
      stream = null;
    }
    if (audioCtx) {
      void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    if (workletUrl) {
      URL.revokeObjectURL(workletUrl);
      workletUrl = null;
    }
    muted = false;
    muteBtn.classList.remove("muted");
    muteBtn.innerHTML = VOICE_ICON;
    if (!keepError) {
      captionRole = null;
      captionText = "";
      captionEl.textContent = "";
      setPhase("idle");
    }
  };

  const activeInputSampleRate = (): number => {
    const p = availableProviders.find((item) => item.id === selectedProviderId);
    return p &&
      Number.isFinite(p.inputSampleRate) &&
      p.inputSampleRate >= 8000 &&
      p.inputSampleRate <= 96000
      ? p.inputSampleRate
      : INPUT_SAMPLE_RATE;
  };

  const handlePcmInput = (samples: Float32Array) => {
    if (muted || !ws || ws.readyState !== WebSocket.OPEN || !audioCtx) return;
    const pcm16f = downsampleToFloat32(
      samples,
      audioCtx.sampleRate,
      activeInputSampleRate(),
    );
    let sumSq = 0;
    for (let i = 0; i < pcm16f.length; i++) {
      const v = pcm16f[i]!;
      sumSq += v * v;
    }
    const micRms = Math.sqrt(sumSq / Math.max(1, pcm16f.length));
    const now = audioCtx.currentTime;
    const refRms = peakSpeakerRms(now - RES_WINDOW_SEC, now + 0.05);
    const speakerPlaying =
      refRms >= RES_SPEAKER_ACTIVE_RMS ||
      (activeSources.size > 0 && now <= nextPlayTime + RES_WINDOW_SEC);
    let targetGain = 1.0;
    if (speakerPlaying) {
      const strongNearEnd =
        micRms > refRms * RES_BARGE_IN_RATIO + RES_BARGE_IN_FLOOR;
      bargeInStreak = strongNearEnd ? bargeInStreak + 1 : 0;
      targetGain = bargeInStreak >= RES_BARGE_IN_FRAMES ? 1.0 : RES_DUCK_GAIN;
    } else {
      bargeInStreak = 0;
    }
    const prevGain = resGain;
    const alpha = targetGain > prevGain ? 0.65 : 0.85;
    resGain = prevGain + (targetGain - prevGain) * alpha;
    if (targetGain === 0 && resGain < 0.01) resGain = 0;
    const pcm = float32ToInt16WithRamp(pcm16f, prevGain, resGain);
    ws.send(pcm.buffer);
  };

  const scheduleReconnect = () => {
    if (userClosing || fatalError || !stream || !audioCtx) {
      if (phase !== "error") teardown(false);
      return;
    }
    stopPlayback();
    if (reconnectAttempt >= RECONNECT_BACKOFF_MS.length) {
      setPhase("error", "Voice disconnected — tap mic to reconnect.");
      teardown(true);
      return;
    }
    const delay = RECONNECT_BACKOFF_MS[reconnectAttempt++]!;
    setPhase("connecting", "Reconnecting…");
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (userClosing || fatalError || !stream || !audioCtx) return;
      openSocket();
    }, delay);
  };

  let boundCid = "";

  const syncActiveAgent = () => {
    const cid = activeAgentId();
    if (cid !== boundCid) clearStreamingTurn();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (cid === boundCid) return;
    boundCid = cid;
    stopPlayback();
    captionRole = null;
    captionText = "";
    if (phase === "speaking" || phase === "tool") setPhase("listening");
    ws.send(JSON.stringify({ type: "switch", cid }));
  };

  const openSocket = () => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const cid = activeAgentId();
    boundCid = cid;
    const params = new URLSearchParams();
    if (cid) params.set("cid", cid);
    if (availableProviders.length > 1 && selectedProviderId) {
      params.set("provider", selectedProviderId);
    }
    if (selectedVoice) params.set("voice", selectedVoice);
    params.set("mode", selectedMode);
    if (selectedMode === "live" && selectedThinking) {
      params.set("thinking", selectedThinking);
    }
    const qs = params.toString() ? `?${params.toString()}` : "";
    const socket = new WebSocket(
      `${proto}//${location.host}/api/voice/ws${qs}`,
    );
    socket.binaryType = "arraybuffer";
    ws = socket;

    socket.addEventListener("message", (event) => {
      if (ws !== socket || typeof event.data !== "string") return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "state") {
        const s = String(msg.state ?? "");
        if (s === "ready") {
          reconnectAttempt = 0;
          setPhase("listening");
          syncActiveAgent();
        } else if (s === "tool") {
          setPhase(
            "tool",
            msg.detail === "send_to_agent"
              ? "Sending to agent…"
              : "Checking agents…",
          );
        } else if (s === "error") {
          if (msg.recoverable === true) {
            return;
          }
          fatalError = true;
          setPhase("error", String(msg.detail || "Voice error."));
          teardown(true);
        }
      } else if (msg.type === "switched") {
        const title =
          typeof msg.title === "string" && msg.title ? msg.title : "";
        if (phase === "speaking" || phase === "tool") setPhase("listening");
        captionRole = null;
        captionText = "";
        captionEl.textContent = title ? `Switched to ${title}` : "";
      } else if (msg.type === "sent" && typeof msg.message === "string") {
        const agent = typeof msg.agent === "string" ? msg.agent : "agent";
        lastUserSpeechAt = 0;
        playReceiptChime();
        setPhase("tool", `Working…`);
        captionRole = null;
        captionText = "";
        captionEl.textContent = `Sent to ${agent}: ${msg.message}`;
      } else if (msg.type === "working") {
        const sec =
          typeof msg.elapsedSec === "number" && msg.elapsedSec > 0
            ? ` (${msg.elapsedSec}s)`
            : "";
        const activity =
          typeof msg.activity === "string" && msg.activity
            ? msg.activity
            : null;
        const act = activity ? ` · ${activity}` : "";
        if (phase !== "speaking") {
          setPhase("tool", `Working${act}${sec}`);
          requestAmbient(
            activity && BUILDING_ACTIVITY_RE.test(activity)
              ? "building"
              : "thinking",
          );
        }
      } else if (msg.type === "audio" && typeof msg.data === "string") {
        const rate =
          typeof msg.sampleRate === "number" ? msg.sampleRate : undefined;
        playPcmChunk(msg.data, rate);
      } else if (msg.type === "interrupted") {
        finishStreamingTurn();
        stopPlayback();
        setPhase("listening");
      } else if (msg.type === "turnComplete") {
        if (selectedMode === "live") {
          if (msg.idle === false) {
            assistantNeedsSpace = true;
          } else {
            finishStreamingTurn();
          }
        }
        if (
          msg.idle !== false &&
          activeSources.size === 0 &&
          phase === "speaking"
        ) {
          setPhase("listening");
        }
      } else if (
        msg.type === "transcript" &&
        typeof msg.text === "string" &&
        (msg.role === "user" || msg.role === "assistant")
      ) {
        if (msg.role === "user") {
          lastUserSpeechAt = Date.now();
          fadeOutAmbient();
        }
        appendStreamingChunk(msg.role, msg.text);
        if (captionRole !== msg.role) {
          captionRole = msg.role;
          captionText = "";
        }
        const sep =
          captionText &&
          !/\s$/.test(captionText) &&
          !/^\s/.test(msg.text) &&
          msg.role === "assistant"
            ? " "
            : "";
        captionText = `${captionText}${sep}${msg.text}`.slice(-240);
        const prefix = msg.role === "user" ? "You: " : "Recurse: ";
        captionEl.textContent = `${prefix}${captionText.trim()}`;
      }
    });

    socket.addEventListener("error", () => {
      // Browser always follows an error event with a close event, which drives
      // auto-reconnect or fatal teardown cleanly.
    });

    socket.addEventListener("close", (ev) => {
      if (ws !== socket) return;
      ws = null;
      if (userClosing || fatalError || ev.code === 1011) {
        if (phase !== "error") teardown(false);
        return;
      }
      scheduleReconnect();
    });
  };

  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      setPhase("error", "Microphone requires HTTPS and browser support.");
      return;
    }
    userClosing = false;
    fatalError = false;
    reconnectAttempt = 0;
    clearReconnectTimer();
    captionRole = null;
    captionText = "";
    captionEl.textContent = "";
    setPhase("connecting");

    try {
      // Create AudioContext, MediaStreamAudioDestinationNode, and offscreen
      // <audio> sink synchronously inside the click gesture BEFORE awaiting
      // getUserMedia(), so iOS Safari VPIO hardware AEC binds cleanly without
      // expiring the user-gesture autoplay token.
      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext })
          .webkitAudioContext;
      audioCtx = new AudioCtor();
      if (audioCtx.state === "suspended") void audioCtx.resume();

      playBus = audioCtx.createGain();
      if (typeof audioCtx.createMediaStreamDestination === "function") {
        mediaDest = audioCtx.createMediaStreamDestination();
        playBus.connect(mediaDest);
        const el = document.createElement("audio");
        el.className = "voice-audio-sink";
        el.autoplay = true;
        el.setAttribute("playsinline", "");
        el.setAttribute("webkit-playsinline", "");
        el.setAttribute("autoplay", "");
        el.srcObject = mediaDest.stream;
        document.body.append(el);
        audioEl = el;
        void el.play().catch(() => {
          if (audioEl === el) fallbackToDirectDestination();
        });
        void attachLoopbackAec(el, mediaDest.stream);
      } else {
        playBus.connect(audioCtx.destination);
      }

      ambient = createAmbientBed(audioCtx, playBus);

      const captured = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      if (userClosing || !audioCtx) {
        for (const t of captured.getTracks()) t.stop();
        return;
      }
      stream = captured;
      if (audioCtx.state === "suspended") await audioCtx.resume();

      const source = audioCtx.createMediaStreamSource(stream);
      silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(audioCtx.destination);

      if (audioCtx.audioWorklet) {
        workletUrl = URL.createObjectURL(
          new Blob([WORKLET_CODE], { type: "application/javascript" }),
        );
        await audioCtx.audioWorklet.addModule(workletUrl);
        const worklet = new AudioWorkletNode(audioCtx, "pcm-capture-processor");
        workletPort = worklet.port;
        worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
          if (event.data instanceof Float32Array) handlePcmInput(event.data);
        };
        source.connect(worklet);
        worklet.connect(silentGain);
        captureNode = worklet;
      } else {
        const proc = audioCtx.createScriptProcessor(4096, 1, 1);
        proc.onaudioprocess = (ev) => {
          handlePcmInput(ev.inputBuffer.getChannelData(0));
        };
        source.connect(proc);
        proc.connect(silentGain);
        captureNode = proc;
      }
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : "Microphone access denied.";
      setPhase("error", msg);
      teardown(true);
      return;
    }

    openSocket();
  };

  btn.addEventListener("click", () => {
    if (phase === "idle" || phase === "error") void start();
    else teardown(false);
  });

  muteBtn.addEventListener("click", () => {
    muted = !muted;
    muteBtn.classList.toggle("muted", muted);
    muteBtn.innerHTML = muted ? VOICE_MUTE_ICON : VOICE_ICON;
    muteBtn.title = muted ? "Unmute microphone" : "Mute microphone";
    muteBtn.setAttribute("aria-label", muteBtn.title);
    if (phase === "listening") setPhase("listening");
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

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !optionsMenu.hidden) {
      closeOptionsMenu();
      optionsBtn.focus({ preventScroll: true });
    }
  });

  endBtn.addEventListener("click", () => {
    closeOptionsMenu();
    teardown(false);
  });

  // Defer to a microtask because recurse:selection-change fires BEFORE
  // sidebar.ts updates state.selectedId to the newly clicked agent.
  const scheduleSyncAgent = () => queueMicrotask(syncActiveAgent);
  window.addEventListener("recurse:selection-change", scheduleSyncAgent);
  window.addEventListener("hashchange", scheduleSyncAgent);
  window.addEventListener("popstate", scheduleSyncAgent);
  window.addEventListener("recurse:phone-view", scheduleSyncAgent);

  window.addEventListener("beforeunload", () => teardown(false));

  // Hide the voice button cleanly if no voice provider is configured.
  void fetch("/api/voice/status")
    .then((r) => (r.ok ? r.json() : null))
    .then(
      (
        data: {
          available?: boolean;
          provider?: string | null;
          voices?: string[];
          providers?: VoiceProviderStatus[];
        } | null,
      ) => {
        if (data && data.available === false) btn.hidden = true;
        const liveProviders = Array.isArray(data?.providers)
          ? data.providers.filter((p) => p.available)
          : [];
        availableProviders = liveProviders;
        if (liveProviders.length > 0) {
          const matched =
            liveProviders.find((p) => p.id === selectedProviderId) ??
            liveProviders.find((p) => p.id === data?.provider) ??
            liveProviders[0]!;
          applyProvider(matched);
        } else if (Array.isArray(data?.voices) && data.voices.length) {
          if (typeof data.provider === "string")
            selectedProviderId = data.provider;
          fillVoices(data.voices);
        }
      },
    )
    .catch(() => {});
}
