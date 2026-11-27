/** Ignore the noise floor, then lift quiet speech without clipping loud voices. */
export function getVoiceLevel(samples: Uint8Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) {
    const amplitude = (sample - 128) / 128;
    sum += amplitude * amplitude;
  }
  const rms = Math.sqrt(sum / samples.length);
  return Math.min(1, Math.sqrt(Math.max(0, rms - 0.012) * 3));
}

/** Frame-rate independent attack/release so pauses settle gently, not abruptly. */
export function smoothVoiceLevel(
  current: number,
  target: number,
  delta: number,
) {
  const response = target > current ? 14 : 3;
  return current + (target - current) * (1 - Math.exp(-response * delta));
}

export type VoiceActivity = "idle" | "microphone" | "assistant";
export type OrbColor = readonly [number, number, number];

export const VOICE_ORB_COLORS: Record<VoiceActivity, OrbColor> = {
  idle: [1, 0.72, 0.12],
  microphone: [0.02, 0.94, 0.78],
  assistant: [1, 0.2, 0.58],
};

/** Hysteresis avoids flickering on quiet syllables; louder mic input can interrupt. */
export function getVoiceActivity(
  current: VoiceActivity,
  microphone: number,
  assistant: number,
): VoiceActivity {
  const microphoneActive =
    microphone > (current === "microphone" ? 0.07 : 0.14);
  const assistantActive = assistant > (current === "assistant" ? 0.07 : 0.14);
  if (microphoneActive && (!assistantActive || microphone > assistant * 1.2)) {
    return "microphone";
  }
  if (assistantActive) return "assistant";
  return "idle";
}
