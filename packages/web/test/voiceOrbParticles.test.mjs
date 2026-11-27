import assert from "node:assert/strict";
import test from "node:test";
import { createOrbParticles } from "../src/lib/voiceOrbParticles.ts";

test("the particle cloud is deterministic between mounts", () => {
  assert.deepEqual(createOrbParticles(100), createOrbParticles(100));
  assert.equal(createOrbParticles().length, 6000 * 4);
});

test("particles fill a bounded 3D volume with independent appearance seeds", () => {
  const data = createOrbParticles();
  let inner = 0;
  let outer = 0;
  const octants = new Set();
  for (let i = 0; i < data.length; i += 4) {
    const [x, y, z, seed] = data.slice(i, i + 4);
    const radius = Math.hypot(x, y, z);
    assert.ok(radius >= 0.25 && radius <= 1.000001);
    assert.ok(seed >= 0 && seed <= 1);
    octants.add(`${x > 0},${y > 0},${z > 0}`);
    if (radius < 0.5) inner++;
    if (radius > 0.9) outer++;
  }
  assert.equal(octants.size, 8);
  assert.ok(inner > 100, "the cloud has volume, not only a spherical shell");
  assert.ok(outer > 1000, "enough outer particles define the silhouette");
});
