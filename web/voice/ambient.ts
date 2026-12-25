// Minimalist Web Audio waiting cue for live voice mode.
// Two subtle, non-musical neutral textures (no melodies or cheesy synths):
//   - "thinking": quiet, warm open-fifth sine breathing swell (D3 + A3).
//   - "building": same quiet breath with a very soft muted studio pulse.

export type AmbientMode = "off" | "thinking" | "building";

export interface AmbientController {
  setMode(mode: AmbientMode): void;
  destroy(): void;
}

const MASTER_GAIN = 0.065;
const FADE_IN_SEC = 0.45;
const FADE_OUT_SEC = 0.22;
const CROSSFADE_SEC = 0.45;
const LOWPASS_HZ = 780;

// Calm open fifth (D3 + A3) for neutral, non-melodic breathing swells
const BREATH_FREQS = [146.83, 220.0] as const;
const BREATH_PERIOD_MS = 3200;
const PULSE_PERIOD_MS = 1800;

export function createAmbientBed(
  ctx: AudioContext,
  destination: AudioNode,
): AmbientController {
  const masterGain = ctx.createGain();
  masterGain.gain.value = 0.0001;

  const masterFilter = ctx.createBiquadFilter();
  masterFilter.type = "lowpass";
  masterFilter.frequency.value = LOWPASS_HZ;
  masterFilter.Q.value = 0.5;

  const thinkingBus = ctx.createGain();
  thinkingBus.gain.value = 0;

  const buildingBus = ctx.createGain();
  buildingBus.gain.value = 0;

  thinkingBus.connect(masterFilter);
  buildingBus.connect(masterFilter);
  masterFilter.connect(masterGain);
  masterGain.connect(destination);

  let mode: AmbientMode = "off";
  let destroyed = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const intervals = new Set<ReturnType<typeof setInterval>>();
  const activeOscs = new Set<OscillatorNode>();
  const activeNodes = new Set<AudioNode>();
  let fadeCleanupTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSchedulers = () => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const iv of intervals) clearInterval(iv);
    intervals.clear();
  };

  const stopAllVoices = () => {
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

  const triggerBreath = (bus: GainNode) => {
    if (destroyed || mode === "off") return;
    const now = ctx.currentTime;
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.28, now + 0.9);
    env.gain.setValueAtTime(0.28, now + 1.5);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 3.0);
    env.connect(bus);
    activeNodes.add(env);

    const oscs: OscillatorNode[] = [];
    const subGains: GainNode[] = [];
    for (let i = 0; i < BREATH_FREQS.length; i++) {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(BREATH_FREQS[i]!, now);
      const subGain = ctx.createGain();
      subGain.gain.value = i === 0 ? 0.65 : 0.35;
      osc.connect(subGain);
      subGain.connect(env);
      activeOscs.add(osc);
      activeNodes.add(subGain);
      osc.start(now);
      osc.stop(now + 3.05);
      oscs.push(osc);
      subGains.push(subGain);
    }

    const first = oscs[0];
    if (first) {
      first.onended = () => {
        for (const osc of oscs) {
          activeOscs.delete(osc);
          try {
            osc.disconnect();
          } catch {}
        }
        for (const subGain of subGains) {
          activeNodes.delete(subGain);
          try {
            subGain.disconnect();
          } catch {}
        }
        activeNodes.delete(env);
        try {
          env.disconnect();
        } catch {}
      };
    }
  };

  const triggerPulse = () => {
    if (destroyed || mode !== "building") return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(220, now);
    osc.frequency.exponentialRampToValueAtTime(176, now + 0.055);
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(0.18, now + 0.01);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);
    osc.connect(env);
    env.connect(buildingBus);
    activeOscs.add(osc);
    activeNodes.add(env);
    osc.start(now);
    osc.stop(now + 0.1);
    osc.onended = () => {
      activeOscs.delete(osc);
      activeNodes.delete(env);
      try {
        osc.disconnect();
        env.disconnect();
      } catch {}
    };
  };

  const startThinkingSchedulers = () => {
    triggerBreath(thinkingBus);
    const iv = setInterval(() => triggerBreath(thinkingBus), BREATH_PERIOD_MS);
    intervals.add(iv);
  };

  const startBuildingSchedulers = () => {
    triggerBreath(buildingBus);
    triggerPulse();
    const bIv = setInterval(() => triggerBreath(buildingBus), BREATH_PERIOD_MS);
    const pIv = setInterval(triggerPulse, PULSE_PERIOD_MS);
    intervals.add(bIv);
    intervals.add(pIv);
  };

  const setMode = (next: AmbientMode) => {
    if (destroyed || next === mode) return;
    const prev = mode;
    mode = next;
    const now = ctx.currentTime;

    if (fadeCleanupTimer) {
      clearTimeout(fadeCleanupTimer);
      fadeCleanupTimer = null;
    }

    if (next === "off") {
      clearSchedulers();
      masterGain.gain.cancelScheduledValues(now);
      masterGain.gain.setValueAtTime(
        Math.max(0.0001, masterGain.gain.value),
        now,
      );
      masterGain.gain.exponentialRampToValueAtTime(0.0001, now + FADE_OUT_SEC);
      fadeCleanupTimer = setTimeout(
        () => {
          fadeCleanupTimer = null;
          if (mode === "off") stopAllVoices();
        },
        FADE_OUT_SEC * 1000 + 80,
      );
      return;
    }

    clearSchedulers();
    if (next === "thinking") {
      thinkingBus.gain.cancelScheduledValues(now);
      buildingBus.gain.cancelScheduledValues(now);
      thinkingBus.gain.setValueAtTime(thinkingBus.gain.value, now);
      buildingBus.gain.setValueAtTime(buildingBus.gain.value, now);
      thinkingBus.gain.linearRampToValueAtTime(1, now + CROSSFADE_SEC);
      buildingBus.gain.linearRampToValueAtTime(0, now + CROSSFADE_SEC);
      startThinkingSchedulers();
    } else {
      thinkingBus.gain.cancelScheduledValues(now);
      buildingBus.gain.cancelScheduledValues(now);
      thinkingBus.gain.setValueAtTime(thinkingBus.gain.value, now);
      buildingBus.gain.setValueAtTime(buildingBus.gain.value, now);
      buildingBus.gain.linearRampToValueAtTime(1, now + CROSSFADE_SEC);
      thinkingBus.gain.linearRampToValueAtTime(0, now + CROSSFADE_SEC);
      startBuildingSchedulers();
    }

    if (prev === "off") {
      masterGain.gain.cancelScheduledValues(now);
      masterGain.gain.setValueAtTime(
        Math.max(0.0001, masterGain.gain.value),
        now,
      );
      masterGain.gain.linearRampToValueAtTime(MASTER_GAIN, now + FADE_IN_SEC);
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
    for (const node of [thinkingBus, buildingBus, masterFilter, masterGain]) {
      try {
        node.disconnect();
      } catch {}
    }
  };

  return { setMode, destroy };
}
