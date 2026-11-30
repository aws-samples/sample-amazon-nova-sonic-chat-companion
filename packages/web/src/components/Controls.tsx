import { Button } from "@/components/ui/button";
import { useAudioStore } from "@/store/audioStore";
import { Settings, Zap, ZapOff } from "lucide-react";
import { useRef, useState } from "react";
import VoiceOrb from "@/components/VoiceOrb";
import { useSocketStore } from "@/store/socketStore";
import { useConfigStore } from "@/store/configStore";
import { useChatStore } from "@/store/chatStore";
import { useErrorStore } from "@/store/errorStore";
import { useAudioConfigStore } from "@/store/audioConfigStore";

interface ControlsProps {
  onConfig?: (isOpen: boolean) => void;
}

export function Controls({ onConfig }: ControlsProps) {
  const {
    isStreaming,
    analyser,
    microphoneAnalyser,
    assistantAnalyser,
    //audioPlayer,
    sessionInitialized,
    setSessionInitialized,
    setStreaming,
    initAudio,
    cleanUpAudio,
  } = useAudioStore();

  const { isConnected, emitEvent } = useSocketStore();
  const {
    setWaitingForUserTranscription,
    setWaitingForAssistantResponse,
    history,
  } = useChatStore();
  const { systemPrompt, voiceId } = useConfigStore();
  const [isToggling, setIsToggling] = useState(false);
  const togglePendingRef = useRef(false);

  const togglePanel = () => {
    onConfig?.(true);
  };

  const initializeSession = async () => {
    if (sessionInitialized) return;
    try {
      console.log("Initialize session");
      emitEvent("sessionStart");
      emitEvent("promptStart", { voiceId });
      emitEvent("systemPrompt", systemPrompt);
      // A new chat has nothing to send; the server may also remember this chat itself.
      if (history.length) emitEvent("history", history);
      emitEvent("audioStart");

      setSessionInitialized(true);
      console.log(`Session initialized with voice: ${voiceId}`);
    } catch (error: any) {
      console.error("Failed to initialize session:", error);
      useErrorStore
        .getState()
        .addError(
          `Failed to initialize session: ${error.message || "Unknown error"}`,
          "error",
        );
    }
  };

  const startStreaming = async () => {
    // clearHistory();
    try {
      // First, make sure the session is initialized
      await initAudio(false);
      // initAudio reports permission/setup errors itself. Do not start a session
      // or illuminate the orb when no microphone was actually initialized.
      if (!useAudioStore.getState().audioProcessor) return;
      console.log("Mic requested");
      await initializeSession();

      // Start processing audio
      useAudioStore.getState().audioProcessor?.start((audioData: string) => {
        // Send the processed audio data to the server
        emitEvent("audioInput", audioData);
      });

      if (useAudioConfigStore.getState().enableRecording) {
        let chunks: BlobPart[] = [];
        const recorder = useAudioStore.getState().mediaRecoder;
        if (!recorder) {
          console.log("Recorder not available");
          useErrorStore.getState().addError(`Recorder not available`, "error");
          return;
        }
        recorder.onstop = () => {
          console.log("recording stopped");
          useAudioStore.getState().addAudioBlobParts(chunks);
        };
        recorder.ondataavailable = (e) => {
          console.log("recording");
          chunks.push(e.data);
        };
        recorder.start();
        console.log("recording started", recorder.state);
      }
      setStreaming(true);
      setWaitingForUserTranscription(true);
      setWaitingForAssistantResponse(false);
    } catch (error: any) {
      console.error("Error starting recording:", error);
      useErrorStore
        .getState()
        .addError(
          `Error starting recording: ${error.message || "Unknown error"}`,
          "error",
        );
    }
  };

  const stopStreaming = async () => {
    if (!isStreaming) return;

    // // Clean up audio processing
    // if (audioProcessor) {
    //   audioProcessor.stop();
    // }

    // if (audioPlayer) {
    //   audioPlayer.stop();
    // }
    const recorder = useAudioStore.getState().mediaRecoder;
    if (recorder?.state === "recording") recorder.stop();
    await cleanUpAudio();
    // Tell server to finalize processing
    emitEvent("stopAudio");

    setStreaming(false);
    setSessionInitialized(false);
    setWaitingForUserTranscription(false);
    setWaitingForAssistantResponse(false);

    // The connection (and on AgentCore, the runtime session with its chat memory)
    // stays open, so the next conversation starts right away.
    console.log("Streaming stopped");
  };

  const toggleStreaming = async () => {
    if (togglePendingRef.current) return;
    togglePendingRef.current = true;
    setIsToggling(true);
    try {
      if (isStreaming) await stopStreaming();
      else await startStreaming();
    } catch (error) {
      useErrorStore
        .getState()
        .addError(
          `Could not update the conversation: ${error instanceof Error ? error.message : "Unknown error"}`,
          "error",
        );
    } finally {
      togglePendingRef.current = false;
      setIsToggling(false);
    }
  };

  return (
    <div
      className="relative shrink-0 pt-2 bg-transparent flex items-center justify-center gap-4 z-10"
      role="group"
      aria-label="Voice controls"
    >
      <div className="flex flex-1">
        {isConnected ? (
          <div className="flex items-center">
            <Zap className="h-6 w-6 mr-1" />
          </div>
        ) : (
          <div className="flex items-center">
            <ZapOff className="h-6 w-6 mr-1" />
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={toggleStreaming}
        disabled={isToggling || (!isConnected && !isStreaming)}
        aria-label={isStreaming ? "Stop conversation" : "Start conversation"}
        aria-pressed={isStreaming}
        aria-busy={isToggling}
        title={
          isToggling
            ? "Updating conversation…"
            : isStreaming
              ? "Stop conversation"
              : "Start conversation"
        }
        className="orb-control relative w-28 h-28 rounded-full border-0 bg-transparent p-0 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed"
      >
        <VoiceOrb
          className="w-full h-full pointer-events-none"
          isPlaying={isStreaming}
          analyser={analyser ?? undefined}
          microphoneAnalyser={microphoneAnalyser ?? undefined}
          assistantAnalyser={assistantAnalyser ?? undefined}
          decorative
        />
      </button>

      <div className="flex flex-1 justify-end">
        <Button
          variant="outline"
          size="icon"
          onClick={togglePanel}
          className="rounded-full"
          title="Configuration"
        >
          <Settings className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}
