import { useEffect, useState, useRef } from "react";
import VoiceOrb from "@/components/VoiceOrb";
import OrganicBackground from "@/components/OrganicBackground";
import { Controls } from "@/components/Controls";
import { ErrorToast } from "@/components/ErrorToast";
import { Toaster } from "@/components/ui/toaster";
import { DebugPanel } from "@/components/DebugPanel";
import { useAudioStore } from "@/store/audioStore";
import { useSocketStore } from "./store/socketStore";
import { useChatStore, ChatMessage } from "./store/chatStore";
import { useSidebarStore } from "./store/sidebarStore";
import { useThemeStore, applyTheme } from "./store/themeStore";
import { useSwipeGesture } from "./hooks/useSwipeGesture";
import { ChatContainer } from "./components/ChatContainer";
import { SwipeIndicator } from "./components/SwipeIndicator";
import clsx from "clsx";
import { ConfigPanel } from "./components/ConfigPanel";
import { useAuthStore } from "./store/authStore";
import { useErrorStore } from "./store/errorStore";

function App() {
  const {
    cleanUpAudio,
    analyser,
    microphoneAnalyser,
    assistantAnalyser,
    isStreaming,
  } = useAudioStore();
  const { initSocket, cleanUpSocket } = useSocketStore();
  const { lastMessage, history } = useChatStore();
  const { isChatVisible, showChat, hideChat } = useSidebarStore();
  const { theme } = useThemeStore();
  const [textBuffer, setTextBuffer] = useState<ChatMessage[]>(
    Array(3).fill(null),
  );
  const appRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const followTranscriptRef = useRef(true);
  const [showConfig, setShowConfig] = useState(false);
  const { waitingForAssistantResponse } = useChatStore();

  // Follow new speech unless the reader has deliberately scrolled back.
  useEffect(() => {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    if (!textBuffer.some(Boolean)) followTranscriptRef.current = true;
    if (followTranscriptRef.current)
      transcript.scrollTop = transcript.scrollHeight;
  }, [textBuffer, waitingForAssistantResponse]);

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (!transcript) return;
    const observer = new ResizeObserver(() => {
      if (followTranscriptRef.current)
        transcript.scrollTop = transcript.scrollHeight;
    });
    observer.observe(transcript);
    if (transcript.firstElementChild)
      observer.observe(transcript.firstElementChild);
    return () => observer.disconnect();
  }, []);

  // Set up swipe gesture detection
  useSwipeGesture(appRef, {
    onSwipeLeft: () => {
      if (history.length > 0) showChat();
    },
    onSwipeRight: () => {
      hideChat();
    },
    threshold: 50,
  });
  // Apply theme when component mounts and when theme changes
  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // Extract token expiration time on app initialization
  useEffect(() => {
    // This is a simplified approach - we'll set expiration to 24 hours from now
    // In a production app, you'd extract the actual expiration from the token
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000; // 24 hours
    useAuthStore.getState().setTokenExpiration(expiresAt);
    console.log("Token expiration set to:", new Date(expiresAt).toISOString());
  }, []);

  // Check token expiration on app initialization
  useEffect(() => {
    if (useAuthStore.getState().isTokenExpired()) {
      console.log(
        "Token expired on app initialization, forcing re-authentication",
      );
      useErrorStore
        .getState()
        .addError(
          "Your session has expired. Redirecting to login...",
          "warning",
        );

      // Force re-authentication after a short delay
      setTimeout(() => {
        useAuthStore.getState().forceReauthentication();
      }, 2000);
    }
  }, []);

  useEffect(() => {
    // Initialize audio and socket connection when the component mounts
    initSocket();
    //initAudio();

    // Set up system theme change listener
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      if (theme === "system") {
        applyTheme("system");
      }
    };

    mediaQuery.addEventListener("change", handleChange);

    return () => {
      cleanUpAudio();
      cleanUpSocket();
      setTextBuffer(Array(3).fill(null));
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, []);

  useEffect(() => {
    if (lastMessage && isStreaming) {
      setTextBuffer((prev) => {
        const newBuffer = [...prev];

        newBuffer.shift();
        newBuffer.push(lastMessage);

        return newBuffer;
      });
    }
  }, [lastMessage]);

  useEffect(() => {
    console.log("Is streaming", isStreaming);
  }, [isStreaming]);

  useEffect(() => {
    if (history.length === 0) {
      hideChat();
      setTextBuffer(new Array(3).fill(null));
    }
  }, [history]);

  return (
    <div
      ref={appRef}
      className="voice-experience flex flex-col h-screen max-w-screen mx-auto p-4 relative isolate overflow-hidden"
    >
      <OrganicBackground />
      {/* Chat sidebar */}
      <div
        className={`absolute top-0 right-0 h-full sm:w-[100vw] max-w-md z-10 transform transition-transform duration-300 ease-in-out ${
          isChatVisible ? "translate-x-0" : "translate-x-full"
        }`}
      >
        <ChatContainer />
      </div>
      {/* Config */}
      <ConfigPanel open={showConfig} onOpenChange={setShowConfig} />

      {/* Main content */}
      {/* Chat tab indicator */}
      <SwipeIndicator />

      <div
        className={`flex flex-col flex-1 min-h-0 w-full transition-transform duration-300 ease-in-out ${
          isChatVisible ? "translate-x-[-90%]" : "translate-x-0"
        }`}
      >
        {/* <StatusBar /> */}
        <div className="flex shrink-0 items-center justify-center h-[min(44vh,24rem)] pt-4">
          <VoiceOrb
            className="h-full aspect-square max-w-full"
            isPlaying={isStreaming}
            analyser={analyser ?? undefined}
            microphoneAnalyser={microphoneAnalyser ?? undefined}
            assistantAnalyser={assistantAnalyser ?? undefined}
          />
        </div>
        <div
          ref={transcriptRef}
          className="live-transcript flex-1 min-h-0 w-full max-w-2xl self-center overflow-y-auto overscroll-contain px-3 sm:px-6"
          role="log"
          aria-label="Live transcript"
          aria-live="polite"
          aria-relevant="additions text"
          tabIndex={0}
          onScroll={(event) => {
            const element = event.currentTarget;
            followTranscriptRef.current =
              element.scrollHeight - element.scrollTop - element.clientHeight <
              48;
          }}
        >
          <div className="min-h-full flex flex-col justify-center gap-5 py-6">
            {textBuffer
              .filter((t) => t !== null)
              .map((t, index) => (
                <p
                  key={`${index}-${t.role}`}
                  className={clsx(
                    "text-base sm:text-lg font-normal leading-relaxed text-center font-transcript whitespace-pre-wrap [overflow-wrap:anywhere] shrink-0",
                    {
                      "text-muted-foreground": t.role === "USER",
                      "text-foreground": t.role === "ASSISTANT",
                    },
                  )}
                >
                  {t.message}
                </p>
              ))}
            {waitingForAssistantResponse && (
              <div
                key="thinking"
                className="text-base sm:text-lg leading-relaxed text-center font-transcript text-muted-foreground italic shrink-0"
              >
                thinking...
              </div>
            )}
          </div>
        </div>

        <Controls onConfig={(isOpen) => setShowConfig(isOpen)} />
        <ErrorToast />
        <Toaster />
      </div>
      <DebugPanel />
    </div>
  );
}

export default App;
