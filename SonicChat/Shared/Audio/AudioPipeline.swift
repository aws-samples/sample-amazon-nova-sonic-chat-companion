import AVFoundation
import os

/// Microphone capture (→ 24 kHz 16-bit PCM) and assistant playback, plus the
/// per-channel voice levels that drive the orb. Replaces the web AudioWorklets.
///
/// `start`, `stop`, `play` and `bargeIn` must be called on the main thread; tap callbacks
/// only touch the converter (configured before the tap is installed) and the level lock.
public final class AudioPipeline: @unchecked Sendable {
    public struct Options: Sendable {
        public var voiceProcessing: Bool
        public var autoGainControl: Bool

        public init(voiceProcessing: Bool, autoGainControl: Bool) {
            self.voiceProcessing = voiceProcessing
            self.autoGainControl = autoGainControl
        }
    }

    public enum Failure: LocalizedError {
        case permissionDenied
        case noInputDevice
        case unstableDevice

        public var errorDescription: String? {
            switch self {
            case .permissionDenied: return "Microphone access was denied. Allow it in System Settings › Privacy & Security."
            case .noInputDevice: return "No microphone is available."
            case .unstableDevice: return "The audio device keeps changing."
            }
        }
    }

    /// Nova Sonic's input and output format.
    public static let sampleRate: Double = 24_000

    /// Called on the main thread when audio stops unrecoverably (e.g. the engine cannot be restarted
    /// after a device change). The pipeline has already stopped itself.
    public var onFailure: (@MainActor (String) -> Void)?

    private let playbackFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: AudioPipeline.sampleRate, channels: 1, interleaved: false)!
    private let sendFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16, sampleRate: AudioPipeline.sampleRate, channels: 1, interleaved: true)!

    private var engine: AVAudioEngine?
    private var player: AVAudioPlayerNode?
    private var observers: [NSObjectProtocol] = []
    private var options: Options?
    private var restartTimes: [Date] = []

    // Tap-thread state, written before the tap is installed.
    private var monoFormat: AVAudioFormat?
    private var converter: AVAudioConverter?
    private var onAudio: (@Sendable (Data) -> Void)?

    private struct Levels {
        var microphone: Float = 0
        var microphoneTime: UInt64 = 0
        var assistant: Float = 0
        var assistantTime: UInt64 = 0
    }
    private let levels = OSAllocatedUnfairLock(initialState: Levels())
    private let log = Logger(subsystem: "SonicChat", category: "audio")

    public init() {}

    public var isRunning: Bool { engine?.isRunning ?? false }

    public static func requestPermission() async -> Bool {
        #if os(iOS)
        return await AVAudioApplication.requestRecordPermission()
        #else
        return await AVCaptureDevice.requestAccess(for: .audio)
        #endif
    }

    /// Starts capture and playback. `onAudio` receives little-endian 16-bit mono PCM at 24 kHz.
    /// Returns a warning when voice processing could not be enabled but audio still works.
    @discardableResult
    public func start(options: Options, onAudio: @escaping @Sendable (Data) -> Void) throws -> String? {
        stop()
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord, mode: options.voiceProcessing ? .voiceChat : .default,
            options: [.defaultToSpeaker, .allowBluetoothHFP])
        try session.setActive(true)
        #endif
        self.options = options
        self.onAudio = onAudio
        restartTimes = []
        do {
            let warning = try startEngine(options)
            observeSystemEvents()
            return warning
        } catch {
            stop()
            throw error
        }
    }

    public func stop() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        options = nil
        tearDownEngine()
        onAudio = nil
        #if os(iOS)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    // MARK: - Engine lifecycle

    /// Creates the engine once per conversation. Voice processing is enabled here and never
    /// toggled again until `stop()`: toggling it is itself a configuration change.
    private func startEngine(_ options: Options) throws -> String? {
        var warning: String?
        let engine = AVAudioEngine()
        if options.voiceProcessing {
            let input = engine.inputNode
            do {
                try input.setVoiceProcessingEnabled(true)
                input.isVoiceProcessingAGCEnabled = options.autoGainControl
                // Keep other apps audible instead of heavily ducking them.
                input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: true, duckingLevel: .min)
            } catch {
                warning = "Echo cancellation is unavailable on this audio device."
                log.error("Voice processing unavailable: \(error.localizedDescription, privacy: .public)")
            }
        }
        let player = AVAudioPlayerNode()
        engine.attach(player)
        self.engine = engine
        self.player = player
        try wireAndStart(reason: "start")
        return warning
    }

    /// (Re)connects the graph for the current hardware formats and starts the engine.
    /// Safe to call again on the same engine after a configuration change stopped it.
    private func wireAndStart(reason: String) throws {
        guard let engine, let player else { return }
        let input = engine.inputNode
        input.removeTap(onBus: 0)
        player.removeTap(onBus: 0)

        let inputFormat = input.outputFormat(forBus: 0)
        let outputFormat = engine.outputNode.outputFormat(forBus: 0)
        log.info("Audio \(reason, privacy: .public): input \(inputFormat.sampleRate, privacy: .public) Hz x\(inputFormat.channelCount, privacy: .public), output \(outputFormat.sampleRate, privacy: .public) Hz x\(outputFormat.channelCount, privacy: .public), voice processing \(input.isVoiceProcessingEnabled, privacy: .public)")
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else { throw Failure.noInputDevice }

        engine.disconnectNodeOutput(player)
        engine.connect(player, to: engine.mainMixerNode, format: playbackFormat)
        // `nil` taps the bus's live format, which can differ from what was reported before start.
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
            self?.processInput(buffer)
        }
        player.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
            self?.meterPlayback(buffer)
        }
        engine.prepare()
        do {
            try engine.start()
        } catch {
            log.error("Audio engine failed to start (\(reason, privacy: .public)): \(String(describing: error), privacy: .public)")
            throw error
        }
        player.play()
    }

    private func tearDownEngine() {
        guard let engine else { return }
        engine.inputNode.removeTap(onBus: 0)
        player?.removeTap(onBus: 0)
        player?.stop()
        engine.stop()
        if engine.inputNode.isVoiceProcessingEnabled {
            try? engine.inputNode.setVoiceProcessingEnabled(false)
        }
        self.engine = nil
        player = nil
        monoFormat = nil
        converter = nil
        levels.withLock { $0 = Levels() }
    }

    /// Route or format changes (voice processing settling, headphones, Bluetooth) and
    /// interruptions stop the engine; restart the same engine rather than ending the conversation.
    private func recover(reason: String) {
        guard options != nil, let engine else { return }
        log.info("Audio \(reason, privacy: .public); engine running: \(engine.isRunning, privacy: .public)")
        guard !engine.isRunning else { return }
        let now = Date()
        restartTimes = restartTimes.filter { now.timeIntervalSince($0) < 3 } + [now]
        do {
            // A device that keeps reconfiguring itself would otherwise loop forever.
            guard restartTimes.count <= 5 else { throw Failure.unstableDevice }
            try wireAndStart(reason: reason)
        } catch {
            stop()
            let message = "Audio stopped: \(error.localizedDescription)"
            // Observers deliver on the main queue.
            MainActor.assumeIsolated { onFailure?(message) }
        }
    }

    private func observeSystemEvents() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) {
            [weak self] notification in
            guard let self, let engine = notification.object as? AVAudioEngine, engine === self.engine else { return }
            self.recover(reason: "configuration change")
        })
        #if os(iOS)
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) {
            [weak self] notification in
            guard let self,
                  let raw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
            // e.g. after a phone call: reactivate the session and resume.
            try? AVAudioSession.sharedInstance().setActive(true)
            self.recover(reason: "interruption ended")
        })
        #endif
    }

    /// Queues assistant audio (little-endian 16-bit mono PCM at 24 kHz).
    public func play(pcm16 data: Data) {
        guard let player, isRunning else { return }
        let count = data.count / 2
        guard count > 0,
              let buffer = AVAudioPCMBuffer(pcmFormat: playbackFormat, frameCapacity: AVAudioFrameCount(count)),
              let output = buffer.floatChannelData?[0]
        else { return }
        buffer.frameLength = AVAudioFrameCount(count)
        data.withUnsafeBytes { raw in
            for index in 0..<count {
                let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))
                output[index] = Float(sample) / 32768
            }
        }
        player.scheduleBuffer(buffer)
        if !player.isPlaying { player.play() }
    }

    /// Drops queued assistant audio when the user interrupts.
    public func bargeIn() {
        guard let player, isRunning else { return }
        player.stop()
        player.play()
    }

    /// Current shaped levels in 0…1. Stale readings fall to zero when taps stop firing.
    public func currentLevels() -> (microphone: Float, assistant: Float) {
        let now = DispatchTime.now().uptimeNanoseconds
        let staleAfter: UInt64 = 300_000_000
        return levels.withLock { state in
            (now &- state.microphoneTime < staleAfter ? state.microphone : 0,
             now &- state.assistantTime < staleAfter ? state.assistant : 0)
        }
    }

    // MARK: - Tap callbacks

    private func processInput(_ buffer: AVAudioPCMBuffer) {
        guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0, let onAudio else { return }
        if monoFormat?.sampleRate != buffer.format.sampleRate {
            monoFormat = AVAudioFormat(
                commonFormat: .pcmFormatFloat32, sampleRate: buffer.format.sampleRate, channels: 1, interleaved: false)
            converter = monoFormat.flatMap { AVAudioConverter(from: $0, to: sendFormat) }
        }
        guard let monoFormat, let converter else { return }
        let frames = Int(buffer.frameLength)
        let level = VoiceLevel.level(rms: VoiceLevel.rms(UnsafeBufferPointer(start: channel, count: frames)))
        let now = DispatchTime.now().uptimeNanoseconds
        levels.withLock {
            $0.microphone = level
            $0.microphoneTime = now
        }

        // Voice-processed input can be multi-channel; the first channel carries the voice.
        guard let mono = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: buffer.frameLength),
              let monoChannel = mono.floatChannelData?[0] else { return }
        mono.frameLength = buffer.frameLength
        monoChannel.update(from: channel, count: frames)

        let capacity = AVAudioFrameCount((Double(frames) * sendFormat.sampleRate / monoFormat.sampleRate).rounded(.up)) + 32
        guard let output = AVAudioPCMBuffer(pcmFormat: sendFormat, frameCapacity: capacity) else { return }
        let source = SingleUseBuffer(mono)
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, inputStatus in
            guard let next = source.take() else {
                inputStatus.pointee = .noDataNow
                return nil
            }
            inputStatus.pointee = .haveData
            return next
        }
        guard status != .error, output.frameLength > 0, let samples = output.int16ChannelData?[0] else {
            if let error { log.error("Mic conversion failed: \(error.localizedDescription)") }
            return
        }
        onAudio(Data(bytes: samples, count: Int(output.frameLength) * MemoryLayout<Int16>.size))
    }

    private func meterPlayback(_ buffer: AVAudioPCMBuffer) {
        guard let channel = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
        let level = VoiceLevel.level(rms: VoiceLevel.rms(UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength))))
        let now = DispatchTime.now().uptimeNanoseconds
        levels.withLock {
            $0.assistant = level
            $0.assistantTime = now
        }
    }
}

/// Hands a buffer to `AVAudioConverter` exactly once per conversion call.
private final class SingleUseBuffer: @unchecked Sendable {
    private var buffer: AVAudioPCMBuffer?
    init(_ buffer: AVAudioPCMBuffer) { self.buffer = buffer }
    func take() -> AVAudioPCMBuffer? {
        defer { buffer = nil }
        return buffer
    }
}
