// Full-duplex browser audio engine for Live voice: routes playback and Brian
// Eno ambient hold music through an awaited local loopback RTCPeerConnection
// into an offscreen <audio> sink so browser hardware AEC3 / WebKit VPIO cancel
// speaker output automatically, while a minimal AudioWorklet captures clean
// 16 kHz Int16 PCM mic frames with zero software gating or ducking.

import {
  createAmbientBed,
  type AmbientController,
  type AmbientMode,
} from "./ambient.js";

const DEFAULT_INPUT_SAMPLE_RATE = 16000;
const DEFAULT_OUTPUT_SAMPLE_RATE = 24000;
const LOOPBACK_TIMEOUT_MS = 1500;
const ECHO_TAIL_SEC = 0.55;
const BARGE_IN_RMS = 0.068;
const BARGE_IN_FRAMES = 4;
const MIC_NOISE_FLOOR = 0.004;
const MIC_LEVEL_RANGE = 0.11;
const MIC_ATTACK = 0.55;
const MIC_RELEASE = 0.22;

// iOS / iPadOS WebKit handles AirPods A2DP <-> HFP route switches and hardware
// VPIO AEC natively on AudioContext.destination, whereas a local loopback
// RTCPeerConnection from MediaStreamAudioDestinationNode frequently goes silent
// across Bluetooth HFP sample-rate switches on iOS.
export function isIOSWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const isIOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  return isIOS;
}

const WORKLET_CODE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buf = [];
    this._len = 0;
    this._target = 2048;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !ch.length) return true;
    const copy = new Float32Array(ch.length);
    copy.set(ch);
    this._buf.push(copy);
    this._len += copy.length;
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

function downsampleToInt16(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Int16Array {
  if (fromRate === toRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]!));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += input[j]!;
      count++;
    }
    const s = Math.max(-1, Math.min(1, count ? sum / count : 0));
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

export interface VoiceAudioOptions {
  inputSampleRate(): number;
  onPcmFrame(pcm: ArrayBuffer): void;
  onMicLevel?(level: number): void;
  onPlaybackStart(): void;
  onPlaybackIdle(): void;
  onBargeIn?(): void;
}

export type VoiceCueKind = "mute" | "unmute" | "confirm" | "cancel";

export interface VoiceAudioController {
  start(): Promise<void>;
  playPcm(b64: string, sampleRate?: number): void;
  playChime(): void;
  playCue(kind: VoiceCueKind): void;
  stopPlayback(): void;
  setAmbient(mode: AmbientMode): void;
  setMuted(muted: boolean): void;
  micTrack(): MediaStreamTrack | null;
  isActive(): boolean;
  isPlaying(): boolean;
  destroy(): void;
}

export function createVoiceAudio(
  options: VoiceAudioOptions,
): VoiceAudioController {
  let audioCtx: AudioContext | null = null;
  let playBus: GainNode | null = null;
  let mediaDest: MediaStreamAudioDestinationNode | null = null;
  let loopbackSendPc: RTCPeerConnection | null = null;
  let loopbackRecvPc: RTCPeerConnection | null = null;
  let audioEl: HTMLAudioElement | null = null;
  let stream: MediaStream | null = null;
  let captureNode: AudioNode | null = null;
  let silentGain: GainNode | null = null;
  let workletUrl: string | null = null;
  let ambient: AmbientController | null = null;
  let nextPlayTime = 0;
  let speakerBusyUntilSec = 0;
  let bargeInStreak = 0;
  let smoothedMicLevel = 0;
  let muted = false;
  let closed = false;
  const activeSources = new Set<AudioBufferSourceNode>();

  const releaseSink = () => {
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

  const attachLoopbackSink = async (
    el: HTMLAudioElement,
    destStream: MediaStream,
  ): Promise<boolean> => {
    if (typeof RTCPeerConnection !== "function") return false;
    const track = destStream.getAudioTracks()[0];
    if (!track) return false;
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
          resolve(ev.streams[0] ?? new MediaStream([ev.track]));
        };
      });
      pc1.addTrack(track, destStream);
      const offer = await pc1.createOffer();
      if (closed || audioEl !== el) {
        pc1.close();
        pc2.close();
        return false;
      }
      await pc1.setLocalDescription(offer);
      await pc2.setRemoteDescription(offer);
      const answer = await pc2.createAnswer();
      await pc2.setLocalDescription(answer);
      await pc1.setRemoteDescription(answer);
      const streamOut = await Promise.race([
        remoteStream,
        new Promise<null>((r) =>
          setTimeout(() => r(null), LOOPBACK_TIMEOUT_MS),
        ),
      ]);
      if (!streamOut || closed || audioEl !== el) {
        if (loopbackSendPc === pc1) loopbackSendPc = null;
        if (loopbackRecvPc === pc2) loopbackRecvPc = null;
        pc1.close();
        pc2.close();
        return false;
      }
      el.srcObject = streamOut;
      await el.play();
      return true;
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
      return false;
    }
  };

  const emitMicLevel = (target: number) => {
    const alpha = target > smoothedMicLevel ? MIC_ATTACK : MIC_RELEASE;
    smoothedMicLevel += (target - smoothedMicLevel) * alpha;
    if (smoothedMicLevel < 0.005) smoothedMicLevel = 0;
    options.onMicLevel?.(smoothedMicLevel);
  };

  const handleSamples = (samples: Float32Array) => {
    if (muted || closed || !audioCtx) return;
    const rate = options.inputSampleRate() || DEFAULT_INPUT_SAMPLE_RATE;
    let sumSq = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i]!;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, samples.length));
    const now = audioCtx.currentTime;
    const speakerBusy = activeSources.size > 0 || now < speakerBusyUntilSec;
    if (speakerBusy) {
      bargeInStreak = rms >= BARGE_IN_RMS ? bargeInStreak + 1 : 0;
      if (bargeInStreak < BARGE_IN_FRAMES) {
        emitMicLevel(0);
        const outLen = Math.max(
          1,
          Math.round((samples.length * rate) / audioCtx.sampleRate),
        );
        options.onPcmFrame(new Int16Array(outLen).buffer);
        return;
      }
      stopPlayback();
      options.onBargeIn?.();
    } else {
      bargeInStreak = 0;
    }
    const normalized = Math.min(
      1,
      Math.max(0, (rms - MIC_NOISE_FLOOR) / MIC_LEVEL_RANGE),
    );
    emitMicLevel(normalized > 0 ? Math.pow(normalized, 0.72) : 0);
    const pcm = downsampleToInt16(samples, audioCtx.sampleRate, rate);
    options.onPcmFrame(pcm.buffer as ArrayBuffer);
  };

  const stopPlayback = () => {
    ambient?.setMode("off");
    speakerBusyUntilSec = 0;
    bargeInStreak = 0;
    for (const src of activeSources) {
      try {
        src.stop();
      } catch {}
    }
    activeSources.clear();
    nextPlayTime = 0;
  };

  const destroy = () => {
    closed = true;
    smoothedMicLevel = 0;
    options.onMicLevel?.(0);
    stopPlayback();
    if (ambient) {
      ambient.destroy();
      ambient = null;
    }
    if (captureNode) {
      try {
        captureNode.disconnect();
      } catch {}
      captureNode = null;
    }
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
    releaseSink();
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
  };

  const ensureOutputRunning = () => {
    if (!audioCtx || closed) return;
    if (audioCtx.state !== "running") {
      void audioCtx.resume().catch(() => {});
    }
    if (audioEl && audioEl.paused) {
      void audioEl.play().catch(() => {});
    }
  };

  const start = async () => {
    closed = false;
    const AudioCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext })
        .webkitAudioContext;
    audioCtx = new AudioCtor();
    audioCtx.onstatechange = () => {
      if (!closed && activeSources.size > 0 && audioCtx?.state !== "running") {
        void audioCtx?.resume().catch(() => {});
      }
    };
    if (audioCtx.state !== "running") void audioCtx.resume().catch(() => {});
    // Synchronously unlock iOS WebKit audio inside the tap gesture before
    // awaiting getUserMedia() so AirPods HFP route switches stay audible.
    try {
      const unlock = audioCtx.createBuffer(1, 1, audioCtx.sampleRate);
      const src = audioCtx.createBufferSource();
      src.buffer = unlock;
      src.connect(audioCtx.destination);
      src.start(0);
    } catch {}

    playBus = audioCtx.createGain();
    ambient = createAmbientBed(audioCtx, playBus);

    const ios = isIOSWebKit();
    if (ios) {
      // On iOS Safari / WebKit, direct AudioContext.destination uses CoreAudio
      // VoiceProcessingIO and survives AirPods A2DP -> HFP route switching.
      playBus.connect(audioCtx.destination);
    }

    const captured = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });
    if (closed || !audioCtx || !playBus) {
      for (const t of captured.getTracks()) t.stop();
      return;
    }
    stream = captured;

    // On non-iOS browsers (Chromium crbug.com/687574), route playback through
    // a local loopback RTCPeerConnection into an offscreen <audio> sink after
    // getUserMedia has settled the audio route so WebRTC AEC3 tracks playback.
    if (!ios) {
      if (typeof audioCtx.createMediaStreamDestination === "function") {
        mediaDest = audioCtx.createMediaStreamDestination();
        playBus.connect(mediaDest);
        const el = document.createElement("audio");
        el.className = "voice-audio-sink";
        el.autoplay = true;
        el.setAttribute("playsinline", "");
        el.setAttribute("webkit-playsinline", "");
        el.setAttribute("autoplay", "");
        document.body.append(el);
        audioEl = el;
        const loopbackReady = await attachLoopbackSink(el, mediaDest.stream);
        if (closed || !audioCtx || !playBus) return;
        if (!loopbackReady) {
          try {
            el.srcObject = mediaDest.stream;
            await el.play();
          } catch {
            if (audioEl === el && playBus && audioCtx) {
              try {
                playBus.disconnect();
                playBus.connect(audioCtx.destination);
              } catch {}
              releaseSink();
            }
          }
        }
      } else {
        playBus.connect(audioCtx.destination);
      }
    }

    // Re-resume after getUserMedia so Bluetooth HFP route switches (e.g.
    // AirPods on iOS) never leave AudioContext suspended or interrupted.
    if (audioCtx.state !== "running") {
      await audioCtx.resume().catch(() => {});
    }
    if (audioEl && audioEl.paused) {
      await audioEl.play().catch(() => {});
    }

    const source = audioCtx.createMediaStreamSource(stream);
    silentGain = audioCtx.createGain();
    silentGain.gain.value = 0;
    silentGain.connect(audioCtx.destination);

    if (audioCtx.audioWorklet) {
      workletUrl = URL.createObjectURL(
        new Blob([WORKLET_CODE], { type: "application/javascript" }),
      );
      await audioCtx.audioWorklet.addModule(workletUrl);
      if (closed || !audioCtx) return;
      const worklet = new AudioWorkletNode(audioCtx, "pcm-capture-processor");
      worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (event.data instanceof Float32Array) handleSamples(event.data);
      };
      source.connect(worklet);
      worklet.connect(silentGain);
      captureNode = worklet;
    } else {
      const proc = audioCtx.createScriptProcessor(4096, 1, 1);
      proc.onaudioprocess = (ev) => {
        handleSamples(ev.inputBuffer.getChannelData(0));
      };
      source.connect(proc);
      proc.connect(silentGain);
      captureNode = proc;
    }
  };

  const playPcm = (b64: string, sampleRate?: number) => {
    if (!audioCtx || !playBus || closed) return;
    ensureOutputRunning();
    const pcm = base64ToInt16(b64);
    if (!pcm.length) return;
    const rate =
      typeof sampleRate === "number" &&
      Number.isFinite(sampleRate) &&
      sampleRate >= 8000 &&
      sampleRate <= 96000
        ? sampleRate
        : DEFAULT_OUTPUT_SAMPLE_RATE;
    const buffer = audioCtx.createBuffer(1, pcm.length, rate);
    const chan = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) chan[i] = pcm[i]! / 32768;
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    src.connect(playBus);
    const now = audioCtx.currentTime;
    const startAt = Math.max(now + 0.015, nextPlayTime);
    nextPlayTime = startAt + buffer.duration;
    speakerBusyUntilSec = Math.max(
      speakerBusyUntilSec,
      nextPlayTime + ECHO_TAIL_SEC,
    );
    activeSources.add(src);
    src.onended = () => {
      activeSources.delete(src);
      if (activeSources.size === 0 && !closed) options.onPlaybackIdle();
    };
    src.start(startAt);
    options.onPlaybackStart();
  };

  const playChime = () => {
    if (!audioCtx || !playBus || closed) return;
    try {
      ensureOutputRunning();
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

  const playCue = (kind: VoiceCueKind) => {
    if (!audioCtx || !playBus || closed) return;
    try {
      ensureOutputRunning();
      const now = audioCtx.currentTime;
      const tones: ReadonlyArray<[number, number, number]> =
        kind === "mute"
          ? [
              [520, 0, 0.055],
              [380, 0.055, 0.065],
            ]
          : kind === "unmute"
            ? [
                [380, 0, 0.055],
                [560, 0.055, 0.065],
              ]
            : kind === "confirm"
              ? [
                  [523.25, 0, 0.055],
                  [659.25, 0.055, 0.08],
                ]
              : [
                  [420, 0, 0.055],
                  [310, 0.06, 0.08],
                ];
      for (const [freq, offset, dur] of tones) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + offset);
        gain.gain.setValueAtTime(0.0001, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.085, now + offset + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);
        osc.connect(gain);
        gain.connect(playBus);
        osc.start(now + offset);
        osc.stop(now + offset + dur + 0.01);
      }
    } catch {}
  };

  return {
    start,
    playPcm,
    playChime,
    playCue,
    stopPlayback,
    setAmbient(mode: AmbientMode) {
      ambient?.setMode(mode);
    },
    setMuted(next: boolean) {
      muted = next;
      if (muted) {
        smoothedMicLevel = 0;
        options.onMicLevel?.(0);
      }
    },
    micTrack() {
      return stream?.getAudioTracks()[0] ?? null;
    },
    isActive() {
      return Boolean(stream && audioCtx && !closed);
    },
    isPlaying() {
      return activeSources.size > 0;
    },
    destroy,
  };
}
