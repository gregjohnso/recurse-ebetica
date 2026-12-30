// Thin Live voice coordinator: connects /api/voice/ws with reconnect backoff
// and agent switching, wiring audio.ts (full-duplex loopback AEC + ambient
// hold music) and bar.ts (Studio #voice-bar + #voice-thread).

import { ensureActiveConversation } from "../composer.js";
import { $ } from "../dom.js";
import { refreshConv } from "../conversation/index.js";
import { DRAFT, embedded, state } from "../state.js";
import {
  createVoiceAudio,
  isIOSWebKit,
  type VoiceAudioController,
} from "./audio.js";
import {
  createVoiceBar,
  type VoicePhase,
  type VoiceProviderStatus,
} from "./bar.js";
import {
  attachHeadsetControls,
  type HeadsetControlsHandle,
  type VoiceControlAction,
} from "./controls.js";

const RECONNECT_BACKOFF_MS = [1000, 2000, 4000] as const;
const AMBIENT_START_DELAY_MS = 450;
const USER_SPEECH_AMBIENT_SUPPRESS_MS = 700;
const VOICE_THINKING_HINT_DELAY_MS = 700;
const CONFIRM_TIMEOUT_MS = 30_000;
const ERROR_DISMISS_MS = 5_000;
const BUILDING_ACTIVITY_RE =
  /\b(?:command|build|running|editing|writing|patching)\b/i;

export function installVoiceComms(): void {
  if (embedded) return;
  const btn = $<HTMLButtonElement>("#voice-btn");
  const shell = $("#composer-shell");
  if (!btn || !shell) return;

  let phase: VoicePhase = "idle";
  let userClosing = false;
  let fatalError = false;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let ambientDelayTimer: ReturnType<typeof setTimeout> | null = null;
  let thinkingHintTimer: ReturnType<typeof setTimeout> | null = null;
  let errorDismissTimer: ReturnType<typeof setTimeout> | null = null;
  let ambientActive = false;
  let pendingAmbientMode: "thinking" | "building" = "thinking";
  let backgroundWorkActive = false;
  let backgroundWorkLabel = "Working";
  let muted = false;
  let headsetControls: HeadsetControlsHandle | null = null;
  let pendingConfirm: {
    prompt: string;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;
  let lastUserSpeechAt = 0;
  let ws: WebSocket | null = null;
  let boundCid = "";

  const activeAgentId = (): string =>
    state.selectedId && state.selectedId !== DRAFT ? state.selectedId : "";

  const logClientEvent = (event: string, detail?: Record<string, unknown>) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "client_event", event, detail }));
    }
  };

  const clearPendingConfirm = () => {
    if (pendingConfirm) {
      clearTimeout(pendingConfirm.timer);
      pendingConfirm = null;
    }
    bar.clearConfirmPending();
  };

  const setMutedState = (nextMuted: boolean, withCue: boolean) => {
    muted = nextMuted;
    bar.setMuted(muted);
    audio.setMuted(muted);
    headsetControls?.syncMicActive(!muted);
    if (withCue) audio.playCue(muted ? "mute" : "unmute");
  };

  const sendHeadsetSignal = (
    action: "confirm" | "cancel",
    via: "headset" | "ui" = "headset",
  ) => {
    clearPendingConfirm();
    audio.playCue(action);
    if (action === "cancel") {
      fadeOutAmbient();
      audio.stopPlayback();
      setPhase("listening");
    }
    bar.setCaption(
      action === "confirm"
        ? via === "ui"
          ? "Confirmed"
          : "Confirmed via headset"
        : via === "ui"
          ? "Cancelled"
          : "Cancelled via headset",
    );
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "signal", action }));
    }
  };

  const handleControlAction = (action: VoiceControlAction) => {
    if (phase === "idle" || phase === "error") return;
    switch (action.type) {
      case "mute_set":
        // Hardware mute (e.g. AirPods Pro 2 stem press) already plays the OS tone.
        setMutedState(action.muted, action.source !== "hardware");
        return;
      case "mute_toggle":
        setMutedState(!muted, true);
        return;
      case "confirm":
        if (pendingConfirm) sendHeadsetSignal("confirm", "headset");
        return;
      case "cancel":
        if (pendingConfirm) {
          sendHeadsetSignal("cancel", "headset");
          return;
        }
        lastUserSpeechAt = Date.now();
        fadeOutAmbient();
        audio.stopPlayback();
        audio.playCue("cancel");
        bar.finishStreaming(null, refreshVoiceRows);
        setPhase("listening");
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "interrupt" }));
        }
        return;
      case "hangup":
        teardown(false);
        return;
    }
  };

  const bar = createVoiceBar(btn, shell, {
    onToggleCall() {
      if (phase === "idle" || phase === "error") void start();
      else teardown(false);
    },
    onEndCall() {
      teardown(false);
    },
    onToggleMute(nextMuted) {
      muted = nextMuted;
      audio.setMuted(nextMuted);
      headsetControls?.syncMicActive(!nextMuted);
    },
    onSettingsChanged() {
      if (phase !== "idle" && phase !== "error") {
        teardown(false);
        void start();
      }
    },
  });

  const audio: VoiceAudioController = createVoiceAudio({
    inputSampleRate: () => bar.inputSampleRate(),
    onPcmFrame(pcm) {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(pcm);
    },
    onMicLevel(level) {
      bar.setMicLevel(level);
    },
    onPlaybackStart() {
      if (phase !== "speaking") setPhase("speaking");
    },
    onPlaybackIdle() {
      if (phase === "speaking") {
        if (backgroundWorkActive) {
          setPhase("tool", backgroundWorkLabel);
          requestAmbient(pendingAmbientMode);
        } else {
          setPhase("listening");
        }
      }
    },
    onBargeIn() {
      lastUserSpeechAt = Date.now();
      fadeOutAmbient();
      bar.finishStreaming(null, refreshVoiceRows);
      setPhase("listening");
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "interrupt" }));
      }
    },
  });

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

  const clearThinkingHint = () => {
    if (thinkingHintTimer) {
      clearTimeout(thinkingHintTimer);
      thinkingHintTimer = null;
    }
  };

  const fadeOutAmbient = () => {
    clearAmbientDelay();
    ambientActive = false;
    audio.setAmbient("off");
  };

  const requestAmbient = (mode: "thinking" | "building") => {
    pendingAmbientMode = mode;
    if (ambientActive) {
      audio.setAmbient(mode);
      return;
    }
    if (ambientDelayTimer) return;
    const sinceUserSpeech = Date.now() - lastUserSpeechAt;
    const waitMs = Math.max(
      AMBIENT_START_DELAY_MS,
      USER_SPEECH_AMBIENT_SUPPRESS_MS - sinceUserSpeech,
    );
    ambientDelayTimer = setTimeout(() => {
      ambientDelayTimer = null;
      if (phase === "tool" && !audio.isPlaying()) {
        ambientActive = true;
        audio.setAmbient(pendingAmbientMode);
      }
    }, waitMs);
  };

  const clearErrorDismiss = () => {
    if (errorDismissTimer) {
      clearTimeout(errorDismissTimer);
      errorDismissTimer = null;
    }
  };

  const setPhase = (next: VoicePhase, label?: string) => {
    clearErrorDismiss();
    phase = next;
    if (next !== "listening") clearThinkingHint();
    if (next !== "tool") fadeOutAmbient();
    bar.setPhase(next, label);
    if (next === "error") {
      errorDismissTimer = setTimeout(() => {
        errorDismissTimer = null;
        if (phase === "error") setPhase("idle");
      }, ERROR_DISMISS_MS);
    }
  };

  const teardown = (keepError = false) => {
    userClosing = !keepError;
    reconnectAttempt = 0;
    clearReconnectTimer();
    clearAmbientDelay();
    clearThinkingHint();
    clearPendingConfirm();
    headsetControls?.detach();
    headsetControls = null;
    ambientActive = false;
    backgroundWorkActive = false;
    backgroundWorkLabel = "Working";
    muted = false;
    lastUserSpeechAt = 0;
    bar.clearStreaming();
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
    audio.destroy();
    bar.setMicLevel(0);
    bar.setMuted(false);
    if (!keepError) {
      bar.clearCaption();
      setPhase("idle");
      void refreshConv({ forceRows: true }).catch(() => {});
    }
  };

  const syncActiveAgent = () => {
    const cid = activeAgentId();
    if (cid !== boundCid) bar.clearStreaming();
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (cid === boundCid) return;
    boundCid = cid;
    fadeOutAmbient();
    audio.stopPlayback();
    bar.clearCaption();
    if (phase === "speaking" || phase === "tool") setPhase("listening");
    ws.send(JSON.stringify({ type: "switch", cid }));
  };

  const refreshVoiceRows = () => refreshConv({ forceRows: true });

  const scheduleReconnect = () => {
    if (userClosing || fatalError || !audio.isActive()) {
      if (phase !== "error") teardown(false);
      return;
    }
    fadeOutAmbient();
    audio.stopPlayback();
    bar.clearStreaming();
    void refreshVoiceRows().catch(() => {});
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
      if (userClosing || fatalError || !audio.isActive()) return;
      openSocket();
    }, delay);
  };

  const openSocket = () => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const cid = activeAgentId();
    boundCid = cid;
    const params = new URLSearchParams();
    if (cid) params.set("cid", cid);
    if (bar.hasMultipleProviders() && bar.selectedProviderId()) {
      params.set("provider", bar.selectedProviderId());
    }
    if (bar.selectedVoice()) params.set("voice", bar.selectedVoice());
    if (bar.selectedThinking()) params.set("thinking", bar.selectedThinking());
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
      const turnId = typeof msg.turnId === "string" ? msg.turnId : null;
      if (msg.type === "state") {
        const s = String(msg.state ?? "");
        if (s === "ready") {
          reconnectAttempt = 0;
          setPhase("listening");
          syncActiveAgent();
          const track = audio.micTrack();
          logClientEvent("headset_ready", {
            profile: headsetControls?.profileId ?? "none",
            micLabel: track?.label?.slice(0, 80) ?? "",
            micMuted: Boolean(track?.muted),
          });
        } else if (s === "tool") {
          const label =
            msg.detail === "thinking"
              ? "Thinking"
              : msg.detail === "send_to_agent"
                ? "Working"
                : msg.detail === "read_agent_reply"
                  ? "Reading workspace"
                  : "Checking workspaces";
          if (phase !== "speaking") {
            setPhase("tool", label);
            if (msg.detail === "thinking" || msg.detail === "send_to_agent") {
              requestAmbient("thinking");
            }
          }
        } else if (s === "error") {
          if (msg.recoverable === true) return;
          fatalError = true;
          setPhase("error", String(msg.detail || "Voice error."));
          teardown(true);
        }
      } else if (msg.type === "switched") {
        const title =
          typeof msg.title === "string" && msg.title ? msg.title : "";
        backgroundWorkActive = false;
        clearPendingConfirm();
        if (phase === "speaking" || phase === "tool") setPhase("listening");
        bar.setCaption(title ? `Switched to ${title}` : "");
      } else if (
        msg.type === "confirm_request" &&
        typeof msg.prompt === "string"
      ) {
        clearPendingConfirm();
        const prompt = msg.prompt.trim();
        pendingConfirm = {
          prompt,
          timer: setTimeout(() => {
            clearPendingConfirm();
          }, CONFIRM_TIMEOUT_MS),
        };
        bar.setConfirmPending(
          prompt,
          () => sendHeadsetSignal("confirm", "ui"),
          () => sendHeadsetSignal("cancel", "ui"),
        );
        bar.setCaption(prompt ? `Confirm: ${prompt}` : "Confirm action");
      } else if (msg.type === "sent" && typeof msg.message === "string") {
        const agent = typeof msg.agent === "string" ? msg.agent : "agent";
        lastUserSpeechAt = 0;
        backgroundWorkActive = true;
        backgroundWorkLabel = "Working";
        pendingAmbientMode = "thinking";
        audio.playChime();
        if (phase !== "speaking") {
          setPhase("tool", "Working");
          requestAmbient("thinking");
        }
        bar.setCaption(`Sent to ${agent}: ${msg.message}`);
      } else if (msg.type === "working") {
        const sec =
          typeof msg.elapsedSec === "number" && msg.elapsedSec > 0
            ? ` (${msg.elapsedSec}s)`
            : "";
        const activity =
          typeof msg.activity === "string" && msg.activity
            ? msg.activity
            : null;
        const label = activity
          ? `${activity[0]!.toUpperCase()}${activity.slice(1)}${sec}`
          : `Working${sec}`;
        const mode =
          activity && BUILDING_ACTIVITY_RE.test(activity)
            ? "building"
            : "thinking";
        backgroundWorkActive = true;
        backgroundWorkLabel = label;
        pendingAmbientMode = mode;
        if (phase !== "speaking") {
          setPhase("tool", label);
          requestAmbient(mode);
        }
      } else if (msg.type === "working_done") {
        backgroundWorkActive = false;
        if (phase === "tool") setPhase("listening");
      } else if (msg.type === "audio" && typeof msg.data === "string") {
        const rate =
          typeof msg.sampleRate === "number" ? msg.sampleRate : undefined;
        audio.playPcm(msg.data, rate);
      } else if (msg.type === "interrupted") {
        bar.finishStreaming(turnId, refreshVoiceRows);
        fadeOutAmbient();
        audio.stopPlayback();
        setPhase("listening");
      } else if (msg.type === "turnComplete") {
        clearThinkingHint();
        if (msg.idle === false) {
          bar.markAssistantSpace();
          if (phase !== "speaking") {
            setPhase("tool", "Thinking");
            requestAmbient("thinking");
          }
        } else {
          bar.finishStreaming(turnId, refreshVoiceRows);
        }
        if (
          msg.idle !== false &&
          !audio.isPlaying() &&
          (phase === "speaking" || phase === "tool")
        ) {
          if (backgroundWorkActive) {
            setPhase("tool", backgroundWorkLabel);
            requestAmbient(pendingAmbientMode);
          } else {
            setPhase("listening");
          }
        }
      } else if (
        msg.type === "transcript" &&
        typeof msg.text === "string" &&
        (msg.role === "user" || msg.role === "assistant")
      ) {
        if (msg.role === "user") {
          lastUserSpeechAt = Date.now();
          clearPendingConfirm();
          fadeOutAmbient();
          clearThinkingHint();
          thinkingHintTimer = setTimeout(() => {
            thinkingHintTimer = null;
            if (phase === "listening" && !audio.isPlaying()) {
              setPhase("tool", "Thinking");
              requestAmbient("thinking");
            }
          }, VOICE_THINKING_HINT_DELAY_MS);
          if (!boundCid && state.selectedId === DRAFT) {
            void ensureActiveConversation().then((created) => {
              if (created) syncActiveAgent();
            });
          }
        } else {
          clearThinkingHint();
        }
        if (boundCid === activeAgentId()) {
          bar.appendStreaming(msg.role, msg.text, turnId);
        }
        bar.appendCaption(msg.role, msg.text);
      }
    });

    socket.addEventListener("error", () => {});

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
    bar.clearCaption();
    setPhase("connecting");

    try {
      await audio.start();
      if (userClosing) return;
      const track = audio.micTrack();
      headsetControls?.detach();
      headsetControls = attachHeadsetControls(
        { ios: isIOSWebKit(), micLabel: track?.label ?? "" },
        {
          micTrack: track,
          isConfirmPending: () => pendingConfirm !== null,
          emit: handleControlAction,
          log: logClientEvent,
        },
      );
      headsetControls.syncMicActive(!muted);
      if (state.selectedId === DRAFT) {
        await ensureActiveConversation();
        if (userClosing) return;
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

  const scheduleSyncAgent = () => queueMicrotask(syncActiveAgent);
  window.addEventListener("recurse:selection-change", scheduleSyncAgent);
  window.addEventListener("hashchange", scheduleSyncAgent);
  window.addEventListener("popstate", scheduleSyncAgent);
  window.addEventListener("recurse:phone-view", scheduleSyncAgent);
  window.addEventListener("beforeunload", () => teardown(false));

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
        if (data && data.available === false) bar.setButtonHidden(true);
        const liveProviders = Array.isArray(data?.providers)
          ? data.providers.filter((p) => p.available)
          : [];
        bar.applyProviders(liveProviders, data?.provider, data?.voices);
      },
    )
    .catch(() => {});
}
