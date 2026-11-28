import { createOrbParticles } from "./voiceOrbParticles.ts";
import { VOICE_ORB_COLORS, type OrbColor } from "./voiceOrb.ts";

const vertexSource = `
precision highp float;
attribute vec4 a_particle;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_level;
uniform float u_motion;
uniform vec3 u_color;
uniform lowp float u_glowPass;
varying float v_alpha;
varying vec3 v_color;

float hash(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }

void main() {
  float t = u_time;
  vec3 p = a_particle.xyz;
  float seed = a_particle.w;
  float radial = length(p);
  vec3 direction = p / radial;

  // Stable, irregularly placed cones pull real particles out of the volume.
  float spikes = 0.0;
  if (u_level > 0.001) {
    for (int i = 0; i < 16; i++) {
      float index = float(i) + 1.0;
      float s = hash(index);
      float azimuth = index * 2.399963 + s * 1.7 + sin(t * 0.18 + s * 6.28) * 0.25;
      float y = hash(index + 23.0) * 1.8 - 0.9;
      float ring = sqrt(1.0 - y * y);
      vec3 axis = vec3(cos(azimuth) * ring, y, sin(azimuth) * ring);
      float sharpness = mix(22.0, 55.0, hash(index + 47.0));
      float height = 0.55 + 0.45 * (0.5 + 0.5 * sin(t * 0.22 + s * 12.0));
      float peak = pow(max(0.0, dot(direction, axis)), sharpness) * height;
      spikes = max(spikes, peak);
    }
  }
  p *= 1.0 + spikes * u_level * 0.52 * smoothstep(0.35, 0.95, radial);
  // Individual particles wander gently, but stay coherent as one cloud.
  p += vec3(sin(t * 0.31 + seed * 32.0), cos(t * 0.27 + seed * 25.0),
            sin(t * 0.23 + seed * 19.0)) * (0.012 + u_level * 0.018) * u_motion;
  float turn = t * 0.10;
  p.xz = mat2(cos(turn), -sin(turn), sin(turn), cos(turn)) * p.xz;
  float tilt = 0.24 + sin(t * 0.14) * 0.12 * u_motion;
  p.yz = mat2(cos(tilt), -sin(tilt), sin(tilt), cos(tilt)) * p.yz;

  float speaking = smoothstep(0.0, 0.75, u_level);
  float radius = mix(0.175, 0.30, speaking) * (1.0 + sin(t * 0.85) * 0.018 * u_motion);
  vec3 world = p * radius;
  float perspective = 3.6 / (3.6 - world.z);
  vec2 projected = world.xy * perspective;
  projected.y += 0.025;
  gl_Position = vec4(projected * min(u_resolution.x, u_resolution.y) / u_resolution * 2.0, 0.0, 1.0);

  // Near particles are brighter and slightly larger; distant ones dissolve into mist.
  float depth = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
  float size = mix(0.65, 1.55, seed) * mix(0.75, 1.15, depth);
  // Zoom the dots themselves as well as the cloud, using the smoothed audio level.
  float dotZoom = mix(1.0, 2.8, speaking);
  // Separate crisp dots, near-field halos, and a much wider soft bloom.
  float spriteScale = u_glowPass > 1.5 ? 22.0 : (u_glowPass > 0.5 ? 6.0 : 1.45);
  gl_PointSize = max(1.0, size * dotZoom * min(u_resolution.x, u_resolution.y) / 360.0) * spriteScale;
  v_alpha = mix(0.25, 0.90, depth) * mix(0.70, 1.0, seed);
  // The entire cloud shares one smoothly transitioning activity color.
  v_color = u_color;
}
`;

const fragmentSource = `
precision mediump float;
uniform lowp float u_glowPass;
uniform lowp float u_emission;
uniform highp float u_level;
varying float v_alpha;
varying vec3 v_color;
void main() {
  float distance = length(gl_PointCoord - 0.5) * 2.0;
  if (u_glowPass > 0.5) {
    // Additive light extends beyond the dot, rather than blurring the dot itself.
    float halo = exp(-distance * distance * 5.5) * (1.0 - smoothstep(0.65, 1.0, distance));
    float strength = u_glowPass > 1.5 ? (0.045 + u_level * 0.035) : (0.20 + u_level * 0.12);
    float alpha = halo * v_alpha * strength;
    if (alpha < 0.001) discard;
    gl_FragColor = vec4(v_color * alpha, alpha);
  } else {
    float alpha = (1.0 - smoothstep(0.72, 1.0, distance)) * min(1.0, v_alpha * 1.5 + 0.15);
    if (alpha < 0.01) discard;
    float hotCore = 1.0 - smoothstep(0.0, 0.40, distance);
    vec3 color = u_emission > 0.5
      ? mix(v_color, vec3(1.0, 0.98, 0.94), hotCore * 0.85)
      : vec3(0.42);
    alpha *= mix(0.65, 1.0, u_emission);
    gl_FragColor = vec4(color * alpha, alpha);
  }
}
`;

export interface VoiceOrbRenderer {
  resize: (width: number, height: number) => void;
  draw: (
    time: number,
    level: number,
    motion: boolean,
    color?: OrbColor,
    emission?: boolean,
  ) => void;
  dispose: () => void;
}

export function createVoiceOrbRenderer(
  canvas: HTMLCanvasElement,
): VoiceOrbRenderer | null {
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias: false,
    premultipliedAlpha: true,
    depth: false,
    powerPreference: "low-power",
  });
  if (!gl) return null;

  const shaders: WebGLShader[] = [];
  let program: WebGLProgram | null = null;
  let buffer: WebGLBuffer | null = null;
  const dispose = () => {
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    shaders.forEach((shader) => gl.deleteShader(shader));
  };
  try {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Could not allocate orb shader");
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(
          gl.getShaderInfoLog(shader) || "Orb shader compilation failed",
        );
      }
      return shader;
    };
    const vertex = compile(gl.VERTEX_SHADER, vertexSource);
    const fragment = compile(gl.FRAGMENT_SHADER, fragmentSource);
    program = gl.createProgram();
    if (!program) throw new Error("Could not allocate orb program");
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(
        gl.getProgramInfoLog(program) || "Orb shader link failed",
      );
    }
    gl.useProgram(program);
    buffer = gl.createBuffer();
    if (!buffer) throw new Error("Could not allocate orb particles");
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const particles = createOrbParticles();
    gl.bufferData(gl.ARRAY_BUFFER, particles, gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, "a_particle");
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 4, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
      gl.ONE,
      gl.ONE_MINUS_SRC_ALPHA,
    );
    gl.clearColor(0, 0, 0, 0);
    const resolution = gl.getUniformLocation(program, "u_resolution");
    const timeUniform = gl.getUniformLocation(program, "u_time");
    const levelUniform = gl.getUniformLocation(program, "u_level");
    const motionUniform = gl.getUniformLocation(program, "u_motion");
    const glowPass = gl.getUniformLocation(program, "u_glowPass");
    const emissionUniform = gl.getUniformLocation(program, "u_emission");
    const colorUniform = gl.getUniformLocation(program, "u_color");
    const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
    const maxSize = Math.min(
      2048,
      viewport[0],
      viewport[1],
      gl.getParameter(gl.MAX_TEXTURE_SIZE),
    );
    return {
      resize(width, height) {
        const ratio = Math.min(
          window.devicePixelRatio || 1,
          3,
          maxSize / Math.max(width, height, 1),
        );
        canvas.width = Math.max(1, Math.round(width * ratio));
        canvas.height = Math.max(1, Math.round(height * ratio));
        gl.viewport(0, 0, canvas.width, canvas.height);
        gl.uniform2f(resolution, canvas.width, canvas.height);
      },
      draw(
        time,
        level,
        motion,
        color = VOICE_ORB_COLORS.idle,
        emission = true,
      ) {
        gl.uniform1f(timeUniform, time);
        gl.uniform1f(levelUniform, emission ? level : 0);
        gl.uniform1f(motionUniform, motion ? 1 : 0);
        gl.uniform3f(colorUniform, color[0], color[1], color[2]);
        gl.uniform1f(emissionUniform, emission ? 1 : 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        if (emission) {
          gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.uniform1f(glowPass, 2);
          gl.drawArrays(gl.POINTS, 0, particles.length / 4);
          gl.uniform1f(glowPass, 1);
          gl.drawArrays(gl.POINTS, 0, particles.length / 4);
        }
        gl.uniform1f(glowPass, 0);
        gl.blendFuncSeparate(
          gl.ONE,
          gl.ONE_MINUS_SRC_ALPHA,
          gl.ONE,
          gl.ONE_MINUS_SRC_ALPHA,
        );
        gl.drawArrays(gl.POINTS, 0, particles.length / 4);
      },
      dispose,
    };
  } catch (error) {
    console.warn("Using the static voice orb fallback:", error);
    dispose();
    return null;
  }
}
