import assert from "node:assert/strict";
import test from "node:test";
import { getVoiceActivity, VOICE_ORB_COLORS } from "../src/lib/voiceOrb.ts";

test("silence is gold; microphone is teal; assistant is pink", () => {
  assert.equal(getVoiceActivity("idle", 0, 0), "idle");
  assert.equal(getVoiceActivity("idle", 0.5, 0), "microphone");
  assert.equal(getVoiceActivity("idle", 0, 0.5), "assistant");
  assert.deepEqual(VOICE_ORB_COLORS.idle, [1, 0.72, 0.12]);
  assert.deepEqual(VOICE_ORB_COLORS.microphone, [0.02, 0.94, 0.78]);
  assert.deepEqual(VOICE_ORB_COLORS.assistant, [1, 0.2, 0.58]);
});

test("hysteresis holds quiet syllables but releases to idle", () => {
  assert.equal(getVoiceActivity("idle", 0.1, 0), "idle");
  assert.equal(getVoiceActivity("microphone", 0.1, 0), "microphone");
  assert.equal(getVoiceActivity("microphone", 0.06, 0), "idle");
  assert.equal(getVoiceActivity("assistant", 0, 0.1), "assistant");
  assert.equal(getVoiceActivity("assistant", 0, 0.06), "idle");
});

test("playback wins over quieter echo, but louder mic speech interrupts", () => {
  assert.equal(getVoiceActivity("assistant", 0.2, 0.5), "assistant");
  assert.equal(getVoiceActivity("assistant", 0.8, 0.4), "microphone");
  assert.equal(getVoiceActivity("microphone", 0.05, 0.5), "assistant");
});
