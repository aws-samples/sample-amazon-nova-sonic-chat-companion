import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";

export type VoiceId =
  | "matthew"
  | "tiffany"
  | "amy"
  | "ambre"
  | "florian"
  | "beatrice"
  | "lorenzo"
  | "greta"
  | "lennart"
  | "lupe"
  | "carlos";

interface ConfigState {
  systemPrompt: string;
  temperature: number;
  voiceId: VoiceId;
  debug: boolean;

  setSystemPrompt: (prompt: string) => void;
  setTemperature: (temperature: number) => void;
  setVoiceId: (voiceId: VoiceId) => void;
  setDebug: (debug: boolean) => void;
}

export const useConfigStore = create<ConfigState>()(
  persist(
    (set) => ({
      systemPrompt:
        "You are a warm, friendly, and helpful voice assistant. Give accurate answers that sound " +
        "natural, direct, and human. Start by answering the user's question clearly in 1–2 sentences. " +
        "Then, expand only enough to make the answer understandable, staying within 3–5 short " +
        "sentences total. Avoid sounding like a lecture or essay.",
      temperature: 0.5,
      voiceId: "matthew",
      debug: false,
      setSystemPrompt: (prompt: string) => set({ systemPrompt: prompt }),
      setTemperature: (temperature: number) => set({ temperature }),
      setVoiceId: (voiceId: VoiceId) => set({ voiceId }),
      setDebug: (debug: boolean) => set({ debug }),
    }),
    {
      name: "audio-chatbot-config", // unique name for localStorage key
      storage: createJSONStorage(() => localStorage), // use localStorage
      // Only persist these state properties
      partialize: (state) => ({
        systemPrompt: state.systemPrompt,
        temperature: state.temperature,
        voiceId: state.voiceId,
        debug: state.debug,
      }),
    }
  )
);
