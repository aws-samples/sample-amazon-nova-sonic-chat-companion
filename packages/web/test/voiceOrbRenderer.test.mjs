import assert from "node:assert/strict";
import test from "node:test";
import { createVoiceOrbRenderer } from "../src/lib/voiceOrbRenderer.ts";

function mockCanvas({ compile = true, link = true } = {}) {
  const calls = [];
  const gl = new Proxy(
    {
      COMPILE_STATUS: 1,
      LINK_STATUS: 2,
      MAX_VIEWPORT_DIMS: 3,
      MAX_TEXTURE_SIZE: 4,
      POINTS: 0,
      ONE: 1,
      ONE_MINUS_SRC_ALPHA: 771,
      getShaderParameter: () => compile,
      getProgramParameter: () => link,
      getShaderInfoLog: () => "test shader failure",
      getProgramInfoLog: () => "test link failure",
      getParameter: (p) => (p === 3 ? [4096, 4096] : 4096),
      createShader: () => ({}),
      createProgram: () => ({}),
      createBuffer: () => ({}),
      getAttribLocation: () => 0,
      getUniformLocation: (_, name) => name,
    },
    {
      get(target, key) {
        return key in target
          ? target[key]
          : (...args) => calls.push([key, ...args]);
      },
    },
  );
  return { canvas: { getContext: () => gl, width: 0, height: 0 }, calls };
}

test("unavailable WebGL returns the graceful fallback", () => {
  assert.equal(createVoiceOrbRenderer({ getContext: () => null }), null);
});

test("Retina backing resolution is sharp but capped for GPU safety", (t) => {
  globalThis.window = { devicePixelRatio: 3 };
  t.after(() => {
    delete globalThis.window;
  });
  const { canvas } = mockCanvas();
  const renderer = createVoiceOrbRenderer(canvas);
  renderer.resize(400, 400);
  assert.equal(canvas.width, 1200);
  assert.equal(canvas.height, 1200);
  renderer.resize(2000, 1000);
  assert.equal(canvas.width, 2048);
  assert.equal(canvas.height, 1024);
  renderer.resize(0, 0);
  assert.equal(canvas.width, 1);
  renderer.dispose();
});

test("draw forwards audio, time and reduced motion to the GPU", () => {
  const { canvas, calls } = mockCanvas();
  const renderer = createVoiceOrbRenderer(canvas);
  renderer.draw(12, 0.6, false);
  assert.ok(
    calls.some(
      (c) => c[0] === "uniform1f" && c[1] === "u_level" && c[2] === 0.6,
    ),
  );
  assert.ok(
    calls.some(
      (c) => c[0] === "uniform1f" && c[1] === "u_motion" && c[2] === 0,
    ),
  );
  assert.ok(
    calls.some((c) => c[0] === "uniform1f" && c[1] === "u_time" && c[2] === 12),
  );
  assert.ok(
    calls.some((c) => c[0] === "drawArrays" && c[1] === 0 && c[3] === 6000),
  );
  assert.equal(calls.filter((c) => c[0] === "drawArrays").length, 3);
  assert.deepEqual(
    calls
      .filter((c) => c[0] === "uniform1f" && c[1] === "u_glowPass")
      .map((c) => c[2]),
    [2, 1, 0],
    "draw wide bloom and additive halos before the sharp particle cores",
  );
  assert.ok(
    calls.some((c) => c[0] === "blendFuncSeparate" && c[1] === 1 && c[2] === 1),
  );
  assert.ok(
    calls.some((c) => c[0] === "clear"),
    "clear old particles to avoid trails",
  );
  renderer.dispose();
  assert.equal(calls.filter((c) => c[0] === "deleteShader").length, 2);
  assert.equal(calls.filter((c) => c[0] === "deleteProgram").length, 1);
  assert.equal(calls.filter((c) => c[0] === "deleteBuffer").length, 1);
});

test("shader and linking failures release resources and return fallback", (t) => {
  t.mock.method(console, "warn", () => {});
  for (const options of [{ compile: false }, { link: false }]) {
    const { canvas, calls } = mockCanvas(options);
    assert.equal(createVoiceOrbRenderer(canvas), null);
    assert.ok(calls.some((c) => c[0] === "deleteShader"));
    if (options.link === false)
      assert.ok(calls.some((c) => c[0] === "deleteProgram"));
  }
});

test("one activity color is shared by every particle and glow pass", () => {
  const { canvas, calls } = mockCanvas();
  const renderer = createVoiceOrbRenderer(canvas);
  renderer.draw(0, 0, false);
  renderer.draw(1, 0.5, true, [0.02, 0.94, 0.78]);
  assert.deepEqual(
    calls.filter((c) => c[0] === "uniform3f"),
    [
      ["uniform3f", "u_color", 1, 0.72, 0.12],
      ["uniform3f", "u_color", 0.02, 0.94, 0.78],
    ],
  );
  renderer.dispose();
});

test("off mode draws only dull particle cores, never bloom or audio spikes", () => {
  const { canvas, calls } = mockCanvas();
  const renderer = createVoiceOrbRenderer(canvas);
  renderer.draw(5, 1, true, [1, 0.72, 0.12], false);
  assert.equal(calls.filter((c) => c[0] === "drawArrays").length, 1);
  assert.deepEqual(
    calls.filter((c) => c[0] === "uniform1f" && c[1] === "u_glowPass"),
    [["uniform1f", "u_glowPass", 0]],
  );
  assert.ok(
    calls.some(
      (c) => c[0] === "uniform1f" && c[1] === "u_emission" && c[2] === 0,
    ),
  );
  assert.ok(
    calls.some((c) => c[0] === "uniform1f" && c[1] === "u_level" && c[2] === 0),
  );
  renderer.dispose();
});
