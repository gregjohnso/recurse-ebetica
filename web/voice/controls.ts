// Thin hardware input-control profile layer for Live voice sessions.
// Normalizes device-specific headset/OS events (Media Session + MediaStreamTrack
// mute/unmute) into a small action vocabulary without touching audio routing.
// To support a new headset/platform, append a profile entry to PROFILES.

export type VoiceControlAction =
  | { type: "mute_set"; muted: boolean; source: "hardware" | "media_session" }
  | { type: "mute_toggle" }
  | { type: "confirm" }
  | { type: "cancel" }
  | { type: "hangup" };

export interface HeadsetControlContext {
  ios: boolean;
  micLabel: string;
}

export interface HeadsetControlEnv {
  micTrack: MediaStreamTrack | null;
  isConfirmPending: () => boolean;
  emit: (action: VoiceControlAction) => void;
  log: (event: string, detail?: Record<string, unknown>) => void;
}

export interface HeadsetControlProfile {
  readonly id: string;
  matches(ctx: HeadsetControlContext): boolean;
  attach(env: HeadsetControlEnv): () => void;
}

export interface HeadsetControlsHandle {
  readonly profileId: string;
  syncMicActive(active: boolean): void;
  detach(): void;
}

type MediaSessionWithMic = MediaSession & {
  setMicrophoneActive?: (active: boolean) => void;
};

const MEDIA_SESSION_ACTIONS: readonly MediaSessionAction[] = [
  "togglemicrophone" as MediaSessionAction,
  "play",
  "pause",
  "nexttrack",
  "hangup" as MediaSessionAction,
];

function bindMediaSessionHandlers(
  handlers: Partial<Record<MediaSessionAction, () => void>>,
  log: HeadsetControlEnv["log"],
): () => void {
  const ms = navigator.mediaSession as MediaSessionWithMic | undefined;
  if (!ms) return () => {};
  try {
    if (typeof MediaMetadata !== "undefined") {
      ms.metadata = new MediaMetadata({
        title: "Recurse Voice",
        artist: "Live session",
      });
    }
    ms.playbackState = "playing";
  } catch {}
  const bound: MediaSessionAction[] = [];
  for (const [action, fn] of Object.entries(handlers) as Array<
    [MediaSessionAction, (() => void) | undefined]
  >) {
    if (!fn) continue;
    try {
      ms.setActionHandler(action, () => {
        log("media_session_action", { action });
        fn();
        try {
          ms.playbackState = "playing";
        } catch {}
      });
      bound.push(action);
    } catch {}
  }
  log("media_session_bound", { actions: bound.join(",") });
  return () => {
    for (const action of MEDIA_SESSION_ACTIONS) {
      try {
        ms.setActionHandler(action, null);
      } catch {}
    }
    try {
      ms.setMicrophoneActive?.(false);
    } catch {}
    try {
      ms.metadata = null;
      ms.playbackState = "none";
    } catch {}
  };
}

function attachTrackMuteObserver(
  track: MediaStreamTrack | null,
  onChange: (muted: boolean) => void,
  log: HeadsetControlEnv["log"],
): () => void {
  if (!track) return () => {};
  const onMute = () => {
    log("mic_track_mute", { label: track.label, readyState: track.readyState });
    onChange(true);
  };
  const onUnmute = () => {
    log("mic_track_unmute", {
      label: track.label,
      readyState: track.readyState,
    });
    onChange(false);
  };
  track.addEventListener("mute", onMute);
  track.addEventListener("unmute", onUnmute);
  if (track.muted) onChange(true);
  return () => {
    track.removeEventListener("mute", onMute);
    track.removeEventListener("unmute", onUnmute);
  };
}

// iOS Safari / AirPods profile:
// - Deliberately avoids a silent <audio> anchor so VoiceProcessingIO/HFP stays stable.
// - Passively syncs UI mute state from OS-level MediaStreamTrack mute/unmute only
//   (never treats track.mute as confirmation, since calls/Siri/earbud removal fire it).
// - Still binds MediaSession togglemicrophone/hangup (and logs any play/pause/nexttrack
//   events iOS Safari delivers) for verification and future iOS support.
const iosAirPodsProfile: HeadsetControlProfile = {
  id: "ios-airpods",
  matches: ({ ios }) => ios,
  attach(env) {
    const cleanups: Array<() => void> = [];
    cleanups.push(
      attachTrackMuteObserver(
        env.micTrack,
        (muted) => env.emit({ type: "mute_set", muted, source: "hardware" }),
        env.log,
      ),
    );
    const onSingle = () => {
      if (env.isConfirmPending()) env.emit({ type: "confirm" });
      else env.emit({ type: "mute_toggle" });
    };
    cleanups.push(
      bindMediaSessionHandlers(
        {
          ["togglemicrophone" as MediaSessionAction]: onSingle,
          play: onSingle,
          pause: onSingle,
          nexttrack: () => env.emit({ type: "cancel" }),
          ["hangup" as MediaSessionAction]: () => env.emit({ type: "hangup" }),
        },
        env.log,
      ),
    );
    return () => {
      for (const fn of cleanups) fn();
    };
  },
};

// Default desktop (Chrome/Edge/Safari/Firefox) & Android profile:
// Full Media Session mute/confirm/cancel/hangup + passive hardware-mute sync.
const genericMediaSessionProfile: HeadsetControlProfile = {
  id: "generic-media-session",
  matches: () => true,
  attach(env) {
    const cleanups: Array<() => void> = [];
    cleanups.push(
      attachTrackMuteObserver(
        env.micTrack,
        (muted) => env.emit({ type: "mute_set", muted, source: "hardware" }),
        env.log,
      ),
    );
    const onSingle = () => {
      if (env.isConfirmPending()) env.emit({ type: "confirm" });
      else env.emit({ type: "mute_toggle" });
    };
    cleanups.push(
      bindMediaSessionHandlers(
        {
          ["togglemicrophone" as MediaSessionAction]: onSingle,
          play: onSingle,
          pause: onSingle,
          nexttrack: () => env.emit({ type: "cancel" }),
          ["hangup" as MediaSessionAction]: () => env.emit({ type: "hangup" }),
        },
        env.log,
      ),
    );
    return () => {
      for (const fn of cleanups) fn();
    };
  },
};

export const HEADSET_CONTROL_PROFILES: readonly HeadsetControlProfile[] = [
  iosAirPodsProfile,
  genericMediaSessionProfile,
];

export function selectHeadsetProfile(
  ctx: HeadsetControlContext,
): HeadsetControlProfile {
  return (
    HEADSET_CONTROL_PROFILES.find((p) => p.matches(ctx)) ??
    genericMediaSessionProfile
  );
}

export function attachHeadsetControls(
  ctx: HeadsetControlContext,
  env: HeadsetControlEnv,
): HeadsetControlsHandle {
  const profile = selectHeadsetProfile(ctx);
  env.log("headset_profile_attached", {
    profile: profile.id,
    ios: ctx.ios,
    micLabel: ctx.micLabel.slice(0, 80),
    hasMediaSession:
      typeof navigator !== "undefined" && !!navigator.mediaSession,
  });
  const detachProfile = profile.attach(env);
  return {
    profileId: profile.id,
    syncMicActive(active: boolean) {
      const ms = navigator.mediaSession as MediaSessionWithMic | undefined;
      try {
        ms?.setMicrophoneActive?.(active);
      } catch {}
    },
    detach() {
      detachProfile();
    },
  };
}
