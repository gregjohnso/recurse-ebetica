// Pure Web Audio procedural ambient waiting bed for live voice mode.
// Two gentle crossfaded textures:
//   - "thinking": Brian Eno "Music for Airports"-inspired Fmaj9 pad swells.
//   - "building": "Apollo"-inspired warm low-passed glassy marimba arpeggio over a soft bass drone.

export type AmbientMode = "off" | "thinking" | "building";

export interface AmbientController {
  setMode(mode: AmbientMode): void;
  destroy(): void;
}

const MASTER_GAIN = 0.036;
const FADE_IN_SEC = 0.9;
const FADE_OUT_SEC = 0.35;
const CROSSFADE_SEC = 0.6;
const LOWPASS_HZ = 650;
const DELAY_SEC = 0.45;
const DELAY_FEEDBACK = 0.36;
const DELAY_WET = 0.32;

// Fmaj9 pitch pool (Hz): F3, A3, C4, E4, G4, A4, C5
const THINKING_NOTES = [
  174.61, 220.0, 261.63, 329.63, 392.0, 440.0, 523.25,
] as const;
// Incommensurate loop intervals (ms) so overlapping swells drift asynchronously
const THINKING_LOOPS_MS = [4200, 6100, 8300] as const;
const THINKING_STAGGER_MS = [0, 1100, 2400] as const;

// Apollo-inspired gentle Fmaj9 arpeggio motif (Hz, null = soft rest)
const BUILDING_MOTIF: readonly (number | null)[] = [
  174.61,
  261.63,
  392.0,
  440.0,
  329.63,
  261.63,
  null,
  392.0,
  523.25,
  440.0,
  329.63,
  261.63,
];
const BUILDING_STEP_MS = 650;
// Soft bass drone fifth: F2 + C3
const DRONE_FREQS = [87.31, 130.81] as const;

export function createAmbientBed(
  ctx: AudioContext,
  destination: AudioNode,
): AmbientController {
  const masterGain = ctx.createGain();
  masterGain.gain.value = 0.0001;

  const masterFilter = ctx.createBiquadFilter();
  masterFilter.type = "lowpass";
  masterFilter.frequency.value = LOWPASS_HZ;
  masterFilter.Q.value = 0.7;

  const delay = ctx.createDelay(1.5);
  delay.delayTime.value = DELAY_SEC;

  const delayFilter = ctx.createBiquadFilter();
  delayFilter.type = "lowpass";
  delayFilter.frequency.value = 560;
  delayFilter.Q.value = 0.5;

  const delayFeedback = ctx.createGain();
  delayFeedback.gain.value = DELAY_FEEDBACK;

  const delayWet = ctx.createGain();
  delayWet.gain.value = DELAY_WET;

  const thinkingBus = ctx.createGain();
  thinkingBus.gain.value = 0;

  const buildingBus = ctx.createGain();
  buildingBus.gain.value = 0;

  thinkingBus.connect(masterFilter);
  buildingBus.connect(masterFilter);
  masterFilter.connect(masterGain);
  masterFilter.connect(delay);
  delay.connect(delayFilter);
  delayFilter.connect(delayWet);
  delayWet.connect(masterGain);
  delayFilter.connect(delayFeedback);
  delayFeedback.connect(delay);
  masterGain.connect(destination);

  let mode: AmbientMode = "off";
  let destroyed = false;
  let thinkingStep = 0;
  let buildingStep = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const activeOscs = new Set<OscillatorNode>();
  const activeNodes = new Set<AudioNode>();
  let droneOscs: OscillatorNode[] = [];
  let droneGain: GainNode | null = null;
  let fadeCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSchedulers = () => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const iv of intervals) clearInterval(iv);
    intervals.clear();
  };

  const stopDrone = () => {
    for (const osc of droneOscs) {
      try {
        osc.stop();
      } catch {}
      try {
        osc.disconnect();
      } catch {}
      activeOscs.delete(osc);
    }
    droneOscs = [];
    if (droneGain) {
      try {
        droneGain.disconnect();
      } catch {}
      activeNodes.delete(droneGain);
      droneGain = null;
    }
  };

  const stopAllVoices = () => {
    stopDrone();
    for (const osc of activeOscs) {
      try {
        osc.stop();
      } catch {}
      try {
        osc.disconnect();
      } catch {}
    }
    activeOscs.clear();
    for (const node of activeNodes) {
      try {
        node.disconnect();
      } catch {}
    }
    activeNodes.clear();
  };

  const triggerThinkingPad = (lane: number) => {
    if (destroyed || mode !== "thinking") return;
    const now = ctx.currentTime;
    const idx = (thinkingStep * 3 + lane * 2) % THINKING_NOTES.length;
    thinkingStep++;
    const freq = THINKING_NOTES[idx]!;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.24, now + 1.8);
    env.gain.setValueAtTime(0.24, now + 3.4);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 6.6);
    env.connect(thinkingBus);
    activeNodes.add(env);

    const sine = ctx.createOscillator();
    sine.type = "sine";
    sine.frequency.setValueAtTime(freq, now);
    sine.detune.setValueAtTime(-3.5, now);

    const triGain = ctx.createGain();
    triGain.gain.value = 0.32;
    const tri = ctx.createOscillator();
    tri.type = "triangle";
    tri.frequency.setValueAtTime(freq, now);
    tri.detune.setValueAtTime(3.5, now);

    sine.connect(env);
    tri.connect(triGain);
    triGain.connect(env);
    activeOscs.add(sine);
    activeOscs.add(tri);
    activeNodes.add(triGain);

    const endAt = now + 6.7;
    sine.start(now);
    tri.start(now);
    sine.stop(endAt);
    tri.stop(endAt);

    sine.onended = () => {
      activeOscs.delete(sine);
      activeOscs.delete(tri);
      activeNodes.delete(triGain);
      activeNodes.delete(env);
      try {
        sine.disconnect();
        tri.disconnect();
        triGain.disconnect();
        env.disconnect();
      } catch {}
    };
  };

  const startThinkingSchedulers = () => {
    for (let lane = 0; lane < THINKING_LOOPS_MS.length; lane++) {
      const intervalMs = THINKING_LOOPS_MS[lane]!;
      const staggerMs = THINKING_STAGGER_MS[lane]!;
      const t = setTimeout(() => {
        timers.delete(t);
        if (destroyed || mode !== "thinking") return;
        triggerThinkingPad(lane);
        const iv = setInterval(() => triggerThinkingPad(lane), intervalMs);
        intervals.add(iv);
      }, staggerMs);
      timers.add(t);
    }
  };

  const startDrone = () => {
    if (droneGain || destroyed) return;
    const now = ctx.currentTime;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.18, now + 1.2);
    g.connect(buildingBus);
    droneGain = g;
    activeNodes.add(g);

    for (let i = 0; i < DRONE_FREQS.length; i++) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(DRONE_FREQS[i]!, now);
      osc.detune.setValueAtTime(i === 0 ? -2 : 2, now);
      osc.connect(g);
      osc.start(now);
      droneOscs.push(osc);
      activeOscs.add(osc);
    }
  };

  const triggerBuildingPluck = () => {
    if (destroyed || mode !== "building") return;
    const freq = BUILDING_MOTIF[buildingStep % BUILDING_MOTIF.length];
    buildingStep++;
    if (freq == null) return;

    const now = ctx.currentTime;
    const filter = ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(740, now);
    filter.Q.value = 0.8;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.28, now + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.54);

    filter.connect(env);
    env.connect(buildingBus);
    activeNodes.add(filter);
    activeNodes.add(env);

    // Warm marimba/glassy fundamental + soft 2nd & 3rd sine harmonics
    const osc1 = ctx.createOscillator();
    osc1.type = "sine";
    osc1.frequency.setValueAtTime(freq, now);

    const osc2 = ctx.createOscillator();
    osc2.type = "sine";
    osc2.frequency.setValueAtTime(freq * 2, now);
    const g2 = ctx.createGain();
    g2.gain.value = 0.2;

    const osc3 = ctx.createOscillator();
    osc3.type = "sine";
    osc3.frequency.setValueAtTime(freq * 3, now);
    const g3 = ctx.createGain();
    g3.gain.value = 0.07;

    osc1.connect(filter);
    osc2.connect(g2);
    g2.connect(filter);
    osc3.connect(g3);
    g3.connect(filter);

    activeOscs.add(osc1);
    activeOscs.add(osc2);
    activeOscs.add(osc3);
    activeNodes.add(g2);
    activeNodes.add(g3);

    const endAt = now + 0.58;
    osc1.start(now);
    osc2.start(now);
    osc3.start(now);
    osc1.stop(endAt);
    osc2.stop(endAt);
    osc3.stop(endAt);

    osc1.onended = () => {
      activeOscs.delete(osc1);
      activeOscs.delete(osc2);
      activeOscs.delete(osc3);
      activeNodes.delete(g2);
      activeNodes.delete(g3);
      activeNodes.delete(filter);
      activeNodes.delete(env);
      try {
        osc1.disconnect();
        osc2.disconnect();
        osc3.disconnect();
        g2.disconnect();
        g3.disconnect();
        filter.disconnect();
        env.disconnect();
      } catch {}
    };
  };

  const startBuildingSchedulers = () => {
    startDrone();
    triggerBuildingPluck();
    const iv = setInterval(triggerBuildingPluck, BUILDING_STEP_MS);
    intervals.add(iv);
  };

  const rampParam = (param: AudioParam, target: number, durSec: number) => {
    const now = ctx.currentTime;
    try {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
      param.linearRampToValueAtTime(target, now + durSec);
    } catch {}
  };

  const setMode = (next: AmbientMode) => {
    if (destroyed || next === mode) return;
    if (fadeCleanupTimer) {
      clearTimeout(fadeCleanupTimer);
      fadeCleanupTimer = null;
    }
    const prev = mode;
    mode = next;
    clearSchedulers();

    if (next === "off") {
      rampParam(masterGain.gain, 0.0001, FADE_OUT_SEC);
      fadeCleanupTimer = setTimeout(
        () => {
          fadeCleanupTimer = null;
          if (mode === "off") stopAllVoices();
        },
        Math.round(FADE_OUT_SEC * 1000) + 40,
      );
      return;
    }

    if (ctx.state === "suspended") void ctx.resume();
    if (prev === "off") {
      rampParam(masterGain.gain, MASTER_GAIN, FADE_IN_SEC);
      thinkingBus.gain.setValueAtTime(
        next === "thinking" ? 1 : 0,
        ctx.currentTime,
      );
      buildingBus.gain.setValueAtTime(
        next === "building" ? 1 : 0,
        ctx.currentTime,
      );
    } else {
      rampParam(thinkingBus.gain, next === "thinking" ? 1 : 0, CROSSFADE_SEC);
      rampParam(buildingBus.gain, next === "building" ? 1 : 0, CROSSFADE_SEC);
    }

    if (next === "thinking") {
      startThinkingSchedulers();
      if (droneGain) {
        const t = setTimeout(
          () => {
            timers.delete(t);
            if (mode !== "building") stopDrone();
          },
          Math.round(CROSSFADE_SEC * 1000) + 40,
        );
        timers.add(t);
      }
    } else {
      startBuildingSchedulers();
    }
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    mode = "off";
    if (fadeCleanupTimer) {
      clearTimeout(fadeCleanupTimer);
      fadeCleanupTimer = null;
    }
    clearSchedulers();
    stopAllVoices();
    for (const node of [
      thinkingBus,
      buildingBus,
      masterFilter,
      delay,
      delayFilter,
      delayFeedback,
      delayWet,
      masterGain,
    ]) {
      try {
        node.disconnect();
      } catch {}
    }
  };

  return { setMode, destroy };
}
