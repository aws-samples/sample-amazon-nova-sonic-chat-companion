import MetalKit
import SwiftUI

/// Per-frame orb state: smoothed levels, activity hysteresis and the blended color.
/// Shared by the Metal renderer (writer) and the SwiftUI aura (reader).
@MainActor
final class OrbSimulation {
    private(set) var time: Float = 0
    private(set) var level: Float = 0
    private(set) var visibleLevel: Float = 0
    private(set) var color = VoiceActivity.idle.color
    private var microphoneLevel: Float = 0
    private var assistantLevel: Float = 0
    private var activity = VoiceActivity.idle

    func step(delta: Float, isPlaying: Bool, reduceMotion: Bool, microphone: Float, assistant: Float) {
        microphoneLevel = VoiceLevel.smooth(current: microphoneLevel, target: isPlaying ? microphone : 0, delta: delta)
        assistantLevel = VoiceLevel.smooth(current: assistantLevel, target: isPlaying ? assistant : 0, delta: delta)
        level = max(microphoneLevel, assistantLevel)
        activity = isPlaying ? activity.next(microphone: microphoneLevel, assistant: assistantLevel) : .idle
        let blend = 1 - exp(-delta * 7)
        color += (activity.color - color) * blend
        visibleLevel = reduceMotion ? level * 0.12 : level
        if !reduceMotion { time += delta * (0.55 + level * 0.6) }
    }
}

/// A volume of softly drifting, emissive particles that reacts to both voices:
/// amber when idle, teal while the user speaks, magenta while the assistant speaks.
struct VoiceOrbView: View {
    var isPlaying: Bool
    var levels: @MainActor () -> (microphone: Float, assistant: Float)

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var simulation = OrbSimulation()
    private let metalAvailable = MTLCreateSystemDefaultDevice() != nil

    var body: some View {
        ZStack {
            if isPlaying {
                TimelineView(.animation) { _ in
                    OrbAura(color: simulation.color, level: simulation.visibleLevel)
                }
            }
            if metalAvailable {
                OrbMetalView(simulation: simulation, isPlaying: isPlaying, reduceMotion: reduceMotion, levels: levels)
            } else {
                StaticOrb(isPlaying: isPlaying)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// Colored light that spills onto the dark backdrop (the web `.voice-orb__aura`).
private struct OrbAura: View {
    var color: SIMD3<Float>
    var level: Float

    var body: some View {
        GeometryReader { proxy in
            let side = min(proxy.size.width, proxy.size.height)
            let glow = Color(.sRGB, red: Double(color.x), green: Double(color.y), blue: Double(color.z))
            ZStack {
                RadialGradient(colors: [glow.opacity(0.95), .clear], center: UnitPoint(x: 0.39, y: 0.42),
                               startRadius: 0, endRadius: side * 0.32)
                RadialGradient(colors: [glow, .clear], center: UnitPoint(x: 0.60, y: 0.45),
                               startRadius: 0, endRadius: side * 0.33)
                RadialGradient(colors: [glow.opacity(0.85), .clear], center: UnitPoint(x: 0.50, y: 0.60),
                               startRadius: 0, endRadius: side * 0.32)
            }
            .blur(radius: 16)
            .blendMode(.screen)
            .opacity(0.75 + Double(level) * 0.25)
            .scaleEffect(1 + CGFloat(level) * 0.3)
        }
    }
}

/// Fallback when Metal is unavailable: a quiet dotted disc.
private struct StaticOrb: View {
    var isPlaying: Bool

    var body: some View {
        Circle()
            .fill(VoiceActivity.idle.swiftUIColor.opacity(isPlaying ? 0.9 : 0.25))
            .mask(Circle().stroke(style: StrokeStyle(lineWidth: 30, dash: [1, 5])))
            .padding(40)
            .shadow(color: isPlaying ? VoiceActivity.idle.swiftUIColor.opacity(0.7) : .clear, radius: 5)
    }
}

extension VoiceActivity {
    var swiftUIColor: Color { Color(.sRGB, red: Double(color.x), green: Double(color.y), blue: Double(color.z)) }
}

// MARK: - Metal view

#if os(macOS)
private typealias PlatformViewRepresentable = NSViewRepresentable
#else
private typealias PlatformViewRepresentable = UIViewRepresentable
#endif

private struct OrbMetalView: PlatformViewRepresentable {
    var simulation: OrbSimulation
    var isPlaying: Bool
    var reduceMotion: Bool
    var levels: @MainActor () -> (microphone: Float, assistant: Float)

    func makeCoordinator() -> OrbRenderer { OrbRenderer(simulation: simulation) }

    #if os(macOS)
    func makeNSView(context: Context) -> MTKView { makeView(context.coordinator) }
    func updateNSView(_ view: MTKView, context: Context) { update(view, context.coordinator) }
    #else
    func makeUIView(context: Context) -> MTKView { makeView(context.coordinator) }
    func updateUIView(_ view: MTKView, context: Context) { update(view, context.coordinator) }
    #endif

    private func makeView(_ renderer: OrbRenderer) -> MTKView {
        let view = MTKView(frame: .zero, device: renderer.device)
        view.colorPixelFormat = .bgra8Unorm
        view.clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        view.framebufferOnly = true
        view.enableSetNeedsDisplay = false
        view.isPaused = false
        #if os(macOS)
        view.layer?.isOpaque = false
        #else
        view.isOpaque = false
        view.backgroundColor = .clear
        #endif
        (view.layer as? CAMetalLayer)?.colorspace = CGColorSpace(name: CGColorSpace.sRGB)
        view.delegate = renderer
        update(view, renderer)
        return view
    }

    private func update(_ view: MTKView, _ renderer: OrbRenderer) {
        renderer.isPlaying = isPlaying
        renderer.reduceMotion = reduceMotion
        renderer.levels = levels
        // Breathing at rest does not need the full frame rate.
        view.preferredFramesPerSecond = isPlaying ? 60 : 30
    }
}

@MainActor
private final class OrbRenderer: NSObject, MTKViewDelegate {
    let device: MTLDevice?
    var isPlaying = false
    var reduceMotion = false
    var levels: @MainActor () -> (microphone: Float, assistant: Float) = { (0, 0) }

    private let simulation: OrbSimulation
    private let queue: MTLCommandQueue?
    private var additive: MTLRenderPipelineState?
    private var over: MTLRenderPipelineState?
    private var particles: MTLBuffer?
    private var particleCount = 0
    private var lastTimestamp: CFTimeInterval = 0

    init(simulation: OrbSimulation) {
        self.simulation = simulation
        device = MTLCreateSystemDefaultDevice()
        queue = device?.makeCommandQueue()
        super.init()
        buildPipelines()
    }

    private func buildPipelines() {
        guard let device else { return }
        do {
            let library = try device.makeLibrary(source: OrbShader.source, options: nil)
            let descriptor = MTLRenderPipelineDescriptor()
            descriptor.vertexFunction = library.makeFunction(name: "orbVertex")
            descriptor.fragmentFunction = library.makeFunction(name: "orbFragment")
            let attachment = descriptor.colorAttachments[0]!
            attachment.pixelFormat = .bgra8Unorm
            attachment.isBlendingEnabled = true
            attachment.sourceRGBBlendFactor = .one
            attachment.sourceAlphaBlendFactor = .one
            attachment.destinationAlphaBlendFactor = .oneMinusSourceAlpha

            attachment.destinationRGBBlendFactor = .one
            additive = try device.makeRenderPipelineState(descriptor: descriptor)
            attachment.destinationRGBBlendFactor = .oneMinusSourceAlpha
            over = try device.makeRenderPipelineState(descriptor: descriptor)

            let samples = OrbParticles.make()
            particleCount = samples.count
            particles = device.makeBuffer(bytes: samples, length: samples.count * MemoryLayout<SIMD4<Float>>.stride)
        } catch {
            print("Voice orb shader failed to build: \(error)")
        }
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    func draw(in view: MTKView) {
        let now = CACurrentMediaTime()
        let delta = lastTimestamp == 0 ? 0 : Float(min(now - lastTimestamp, 0.05))
        lastTimestamp = now
        let input = isPlaying ? levels() : (microphone: 0, assistant: 0)
        simulation.step(delta: delta, isPlaying: isPlaying, reduceMotion: reduceMotion,
                        microphone: input.microphone, assistant: input.assistant)

        guard let queue, let additive, let over, let particles,
              let pass = view.currentRenderPassDescriptor, let drawable = view.currentDrawable,
              let commands = queue.makeCommandBuffer(),
              let encoder = commands.makeRenderCommandEncoder(descriptor: pass)
        else { return }

        var uniforms = OrbUniforms(
            resolution: SIMD2(Float(view.drawableSize.width), Float(view.drawableSize.height)),
            time: simulation.time,
            level: isPlaying ? simulation.visibleLevel : 0,
            motion: reduceMotion ? 0 : 1,
            glowPass: 0,
            emission: isPlaying ? 1 : 0,
            color: SIMD4(simulation.color, 1))

        encoder.setVertexBuffer(particles, offset: 0, index: 0)
        func drawPass(_ glow: Float) {
            uniforms.glowPass = glow
            encoder.setVertexBytes(&uniforms, length: MemoryLayout<OrbUniforms>.stride, index: 1)
            encoder.setFragmentBytes(&uniforms, length: MemoryLayout<OrbUniforms>.stride, index: 1)
            encoder.drawPrimitives(type: .point, vertexStart: 0, vertexCount: particleCount)
        }
        if isPlaying {
            encoder.setRenderPipelineState(additive)
            drawPass(2)
            drawPass(1)
        }
        encoder.setRenderPipelineState(over)
        drawPass(0)
        encoder.endEncoding()
        commands.present(drawable)
        commands.commit()
    }
}
