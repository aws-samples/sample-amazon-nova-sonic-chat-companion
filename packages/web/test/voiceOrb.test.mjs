import assert from "node:assert/strict";
import test from "node:test";
import { getVoiceLevel, smoothVoiceLevel } from "../src/lib/voiceOrb.ts";

test("silence and the microphone noise floor leave the orb calm", () => {
  assert.equal(getVoiceLevel(new Uint8Array()), 0);
  assert.equal(getVoiceLevel(new Uint8Array(512).fill(128)), 0);
  assert.equal(getVoiceLevel(new Uint8Array(512).fill(129)), 0);
});

test("speech energy increases with volume and stays bounded", () => {
  const quiet = getVoiceLevel(new Uint8Array([120, 136]));
  const loud = getVoiceLevel(new Uint8Array([64, 192]));
  assert.ok(quiet > 0);
  assert.ok(loud > quiet);
  assert.equal(getVoiceLevel(new Uint8Array([0, 255])), 1);
});

test("attack is quicker than release and silence settles smoothly", () => {
  const attack = smoothVoiceLevel(0, 1, 1 / 60);
  const release = 1 - smoothVoiceLevel(1, 0, 1 / 60);
  assert.ok(attack > release);
  assert.ok(smoothVoiceLevel(1, 0, 1 / 60) > 0);
  assert.ok(smoothVoiceLevel(1, 0, 3) < 0.001);
});

test("smoothing is independent of display frame rate", () => {
  let level = 0;
  for (let frame = 0; frame < 60; frame++) {
    level = smoothVoiceLevel(level, 1, 1 / 60);
  }
  assert.ok(Math.abs(level - smoothVoiceLevel(0, 1, 1)) < 1e-12);
});
