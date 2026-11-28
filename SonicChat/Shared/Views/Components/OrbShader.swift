import Foundation

/// Metal port of the WebGL particle orb (`packages/web/src/lib/voiceOrbRenderer.ts`).
/// Compiled at runtime so the package builds with plain `swift build`.
enum OrbShader {
    static let source = """
    #include <metal_stdlib>
    using namespace metal;

    struct OrbUniforms {
        float2 resolution;
        float time;
        float level;
        float motion;
        float glowPass;
        float emission;
        float padding;
        float4 color;
    };

    struct OrbVertexOut {
        float4 position [[position]];
        float pointSize [[point_size]];
        float alpha;
        float3 color;
    };

    static float orbHash(float n) { return fract(sin(n * 127.1 + 311.7) * 43758.5453); }

    vertex OrbVertexOut orbVertex(uint vid [[vertex_id]],
                                  const device float4 *particles [[buffer(0)]],
                                  constant OrbUniforms &u [[buffer(1)]]) {
        float t = u.time;
        float3 p = particles[vid].xyz;
        float seed = particles[vid].w;
        float radial = length(p);
        float3 direction = p / radial;

        // Stable, irregularly placed cones pull real particles out of the volume.
        float spikes = 0.0;
        if (u.level > 0.001) {
            for (int i = 0; i < 16; i++) {
                float index = float(i) + 1.0;
                float s = orbHash(index);
                float azimuth = index * 2.399963 + s * 1.7 + sin(t * 0.18 + s * 6.28) * 0.25;
                float y = orbHash(index + 23.0) * 1.8 - 0.9;
                float ring = sqrt(1.0 - y * y);
                float3 axis = float3(cos(azimuth) * ring, y, sin(azimuth) * ring);
                float sharpness = mix(22.0, 55.0, orbHash(index + 47.0));
                float height = 0.55 + 0.45 * (0.5 + 0.5 * sin(t * 0.22 + s * 12.0));
                float peak = powr(max(0.0, dot(direction, axis)), sharpness) * height;
                spikes = max(spikes, peak);
            }
        }
        p *= 1.0 + spikes * u.level * 0.52 * smoothstep(0.35, 0.95, radial);
        // Individual particles wander gently, but stay coherent as one cloud.
        p += float3(sin(t * 0.31 + seed * 32.0), cos(t * 0.27 + seed * 25.0),
                    sin(t * 0.23 + seed * 19.0)) * (0.012 + u.level * 0.018) * u.motion;
        float turn = t * 0.10;
        p.xz = float2x2(float2(cos(turn), -sin(turn)), float2(sin(turn), cos(turn))) * p.xz;
        float tilt = 0.24 + sin(t * 0.14) * 0.12 * u.motion;
        p.yz = float2x2(float2(cos(tilt), -sin(tilt)), float2(sin(tilt), cos(tilt))) * p.yz;

        float speaking = smoothstep(0.0, 0.75, u.level);
        float radius = mix(0.175, 0.30, speaking) * (1.0 + sin(t * 0.85) * 0.018 * u.motion);
        float3 world = p * radius;
        float perspective = 3.6 / (3.6 - world.z);
        float2 projected = world.xy * perspective;
        projected.y += 0.025;
        float minResolution = min(u.resolution.x, u.resolution.y);

        OrbVertexOut out;
        out.position = float4(projected * minResolution / u.resolution * 2.0, 0.0, 1.0);
        // Near particles are brighter and slightly larger; distant ones dissolve into mist.
        float depth = clamp(p.z * 0.5 + 0.5, 0.0, 1.0);
        float size = mix(0.65, 1.55, seed) * mix(0.75, 1.15, depth);
        float dotZoom = mix(1.0, 2.8, speaking);
        // Crisp dots, near-field halos, and a much wider soft bloom.
        float spriteScale = u.glowPass > 1.5 ? 22.0 : (u.glowPass > 0.5 ? 6.0 : 1.45);
        out.pointSize = max(1.0, size * dotZoom * minResolution / 360.0) * spriteScale;
        out.alpha = mix(0.25, 0.90, depth) * mix(0.70, 1.0, seed);
        out.color = u.color.rgb;
        return out;
    }

    fragment float4 orbFragment(OrbVertexOut in [[stage_in]],
                                float2 pointCoord [[point_coord]],
                                constant OrbUniforms &u [[buffer(1)]]) {
        float distance = length(pointCoord - 0.5) * 2.0;
        if (u.glowPass > 0.5) {
            // Additive light extends beyond the dot, rather than blurring the dot itself.
            float halo = exp(-distance * distance * 5.5) * (1.0 - smoothstep(0.65, 1.0, distance));
            float strength = u.glowPass > 1.5 ? (0.045 + u.level * 0.035) : (0.20 + u.level * 0.12);
            float alpha = halo * in.alpha * strength;
            if (alpha < 0.001) discard_fragment();
            return float4(in.color * alpha, alpha);
        }
        float alpha = (1.0 - smoothstep(0.72, 1.0, distance)) * min(1.0, in.alpha * 1.5 + 0.15);
        if (alpha < 0.01) discard_fragment();
        float hotCore = 1.0 - smoothstep(0.0, 0.40, distance);
        float3 color = u.emission > 0.5
            ? mix(in.color, float3(1.0, 0.98, 0.94), hotCore * 0.85)
            : float3(0.42);
        alpha *= mix(0.65, 1.0, u.emission);
        return float4(color * alpha, alpha);
    }
    """
}

/// Matches `OrbUniforms` in the shader (48 bytes, `color` 16-byte aligned).
struct OrbUniforms {
    var resolution: SIMD2<Float>
    var time: Float
    var level: Float
    var motion: Float
    var glowPass: Float
    var emission: Float
    var padding: Float = 0
    var color: SIMD4<Float>
}

/// Stable volume samples: redraws never regenerate a flickering cloud.
/// Same LCG and seed as `createOrbParticles`, so the cloud matches the web orb.
enum OrbParticles {
    static func make(count: Int = 6000) -> [SIMD4<Float>] {
        var state: UInt32 = 17431
        func random() -> Double {
            state = state &* 1_664_525 &+ 1_013_904_223
            return Double(state) / 4_294_967_296
        }
        return (0..<count).map { _ in
            let y = random() * 2 - 1
            let angle = random() * .pi * 2
            let ring = (1 - y * y).squareRoot()
            let radius = 0.25 + 0.75 * cbrt(random())
            let seed = random()
            return SIMD4(Float(cos(angle) * ring * radius), Float(y * radius), Float(sin(angle) * ring * radius), Float(seed))
        }
    }
}
