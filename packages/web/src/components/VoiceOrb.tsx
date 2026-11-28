import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  getVoiceLevel,
  smoothVoiceLevel,
  getVoiceActivity,
  VOICE_ORB_COLORS,
  type VoiceActivity,
} from "@/lib/voiceOrb";
import { createVoiceOrbRenderer } from "@/lib/voiceOrbRenderer";

interface VoiceOrbProps {
  analyser?: AnalyserNode;
  microphoneAnalyser?: AnalyserNode;
  assistantAnalyser?: AnalyserNode;
  isPlaying: boolean;
  className?: string;
  style?: CSSProperties;
  decorative?: boolean;
}

/** A Retina-resolution volume of softly drifting, emissive particles. */
export default function VoiceOrb({
  analyser,
  microphoneAnalyser,
  assistantAnalyser,
  isPlaying,
  className,
  style,
  decorative = false,
}: VoiceOrbProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const auraRef = useRef<HTMLDivElement>(null);
  const audioRef = useRef({
    analyser,
    microphoneAnalyser,
    assistantAnalyser,
    isPlaying,
  });
  const [fallback, setFallback] = useState(false);
  audioRef.current = {
    analyser,
    microphoneAnalyser,
    assistantAnalyser,
    isPlaying,
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let renderer = createVoiceOrbRenderer(canvas);
    setFallback(!renderer);
    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let reducedMotion = motionQuery.matches;
    let frame = 0;
    let lastTime = 0;
    let time = 0;
    let level = 0;
    let microphoneLevel = 0;
    let assistantLevel = 0;
    let activity: VoiceActivity = "idle";
    const color: [number, number, number] = [...VOICE_ORB_COLORS.idle];
    const buffers = new WeakMap<AnalyserNode, Uint8Array<ArrayBuffer>>();
    let contextLost = false;

    const readLevel = (analyser?: AnalyserNode) => {
      if (!audioRef.current.isPlaying || analyser?.context.state !== "running")
        return 0;
      let samples = buffers.get(analyser);
      if (!samples || samples.length !== analyser.fftSize) {
        samples = new Uint8Array(analyser.fftSize);
        buffers.set(analyser, samples);
      }
      analyser.getByteTimeDomainData(samples);
      return getVoiceLevel(samples);
    };

    const resize = () => {
      const bounds = canvas.getBoundingClientRect();
      renderer?.resize(bounds.width, bounds.height);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    // Also refresh the backing resolution when moving between different-DPI screens.
    window.addEventListener("resize", resize);
    resize();

    const draw = (timestamp: number) => {
      if (!renderer || contextLost) return;
      const delta = lastTime
        ? Math.min((timestamp - lastTime) / 1000, 0.05)
        : 0;
      lastTime = timestamp;
      const audio = audioRef.current;
      // Prefer isolated channels; the mixed analyser remains a legacy fallback.
      const microphone = readLevel(audio.microphoneAnalyser ?? audio.analyser);
      const assistant = readLevel(audio.assistantAnalyser);
      microphoneLevel = smoothVoiceLevel(microphoneLevel, microphone, delta);
      assistantLevel = smoothVoiceLevel(assistantLevel, assistant, delta);
      level = Math.max(microphoneLevel, assistantLevel);
      activity = audio.isPlaying
        ? getVoiceActivity(activity, microphoneLevel, assistantLevel)
        : "idle";
      const targetColor = VOICE_ORB_COLORS[activity];
      const colorBlend = 1 - Math.exp(-delta * 7);
      for (let channel = 0; channel < 3; channel++) {
        color[channel] += (targetColor[channel] - color[channel]) * colorBlend;
      }
      if (containerRef.current) {
        containerRef.current.dataset.voiceState = audio.isPlaying
          ? activity
          : "off";
        containerRef.current.style.setProperty(
          "--orb-glow",
          color.map((c) => Math.round(c * 255)).join(" "),
        );
      }
      const visibleLevel = reducedMotion ? level * 0.12 : level;
      if (auraRef.current) {
        auraRef.current.style.opacity = audio.isPlaying
          ? String(0.75 + visibleLevel * 0.25)
          : "0";
        auraRef.current.style.transform = `scale(${1 + visibleLevel * 0.3})`;
      }
      if (!reducedMotion) time += delta * (0.55 + level * 0.6);
      renderer.draw(
        time,
        audio.isPlaying ? visibleLevel : 0,
        !reducedMotion,
        color,
        audio.isPlaying,
      );
      frame = requestAnimationFrame(draw);
    };
    const restart = () => {
      cancelAnimationFrame(frame);
      lastTime = 0;
      if (!document.hidden && !contextLost && renderer)
        frame = requestAnimationFrame(draw);
    };
    const onMotionChange = () => {
      reducedMotion = motionQuery.matches;
    };
    const onContextLost = (event: Event) => {
      event.preventDefault();
      contextLost = true;
      setFallback(true);
      cancelAnimationFrame(frame);
    };
    const onContextRestored = () => {
      // The browser already released the lost context's resources. Its old
      // handles must not be deleted from the newly restored context.
      renderer = createVoiceOrbRenderer(canvas);
      contextLost = false;
      setFallback(!renderer);
      resize();
      restart();
    };
    motionQuery.addEventListener("change", onMotionChange);
    document.addEventListener("visibilitychange", restart);
    canvas.addEventListener("webglcontextlost", onContextLost);
    canvas.addEventListener("webglcontextrestored", onContextRestored);
    restart();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", resize);
      motionQuery.removeEventListener("change", onMotionChange);
      document.removeEventListener("visibilitychange", restart);
      canvas.removeEventListener("webglcontextlost", onContextLost);
      canvas.removeEventListener("webglcontextrestored", onContextRestored);
      renderer?.dispose();
    };
  }, []);

  return (
    <div
      ref={containerRef}
      data-voice-state={isPlaying ? "idle" : "off"}
      data-emissive={isPlaying}
      className={`voice-orb ${className ?? ""}`}
      style={
        {
          "--orb-glow": "255 184 31",
          ...style,
          position: "relative",
        } as CSSProperties
      }
      role={decorative ? undefined : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={
        decorative
          ? undefined
          : "Voice orb — gently breathing when quiet, reacting to speech when audio is active"
      }
    >
      <div ref={auraRef} className="voice-orb__aura" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className="block h-full w-full"
        style={{ opacity: fallback ? 0 : 1 }}
        aria-hidden="true"
      />
      {fallback && (
        <div
          aria-hidden="true"
          style={{
            position: "absolute",
            inset: "32.5%",
            borderRadius: "50%",
            background:
              "radial-gradient(circle at 1px 1px, rgb(var(--orb-glow)) 0.7px, transparent 1.3px)",
            backgroundSize: "6px 6px",
            filter: isPlaying
              ? "drop-shadow(0 0 5px rgb(var(--orb-glow) / 0.7))"
              : "grayscale(1) brightness(0.45)",
            maskImage: "radial-gradient(circle, black 20%, transparent 72%)",
            WebkitMaskImage:
              "radial-gradient(circle, black 20%, transparent 72%)",
          }}
        />
      )}
    </div>
  );
}
