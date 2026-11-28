import Foundation

/// Audio-level shaping shared with the web orb (`packages/web/src/lib/voiceOrb.ts`).
public enum VoiceLevel {
    /// Ignore the noise floor, then lift quiet speech without clipping loud voices.
    public static func level(rms: Float) -> Float {
        min(1, (max(0, rms - 0.012) * 3).squareRoot())
    }

    public static func rms(_ samples: UnsafeBufferPointer<Float>) -> Float {
        guard !samples.isEmpty else { return 0 }
        var sum: Float = 0
        for sample in samples { sum += sample * sample }
        return (sum / Float(samples.count)).squareRoot()
    }

    /// Frame-rate independent attack/release so pauses settle gently, not abruptly.
    public static func smooth(current: Float, target: Float, delta: Float) -> Float {
        let response: Float = target > current ? 14 : 3
        return current + (target - current) * (1 - exp(-response * delta))
    }
}

public enum VoiceActivity: Sendable {
    case idle, microphone, assistant

    /// Linear RGB, matching `VOICE_ORB_COLORS`: amber idle, teal user, magenta assistant.
    public var color: SIMD3<Float> {
        switch self {
        case .idle: return SIMD3(1, 0.72, 0.12)
        case .microphone: return SIMD3(0.02, 0.94, 0.78)
        case .assistant: return SIMD3(1, 0.2, 0.58)
        }
    }

    /// Hysteresis avoids flickering on quiet syllables; louder mic input can interrupt.
    public func next(microphone: Float, assistant: Float) -> VoiceActivity {
        let microphoneActive = microphone > (self == .microphone ? 0.07 : 0.14)
        let assistantActive = assistant > (self == .assistant ? 0.07 : 0.14)
        if microphoneActive && (!assistantActive || microphone > assistant * 1.2) { return .microphone }
        if assistantActive { return .assistant }
        return .idle
    }
}
