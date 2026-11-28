import { AudioType, AudioMediaType, TextMediaType } from "./types";

export const NovaSonicModelId = "amazon.nova-2-5-sonic";

export const DefaultInferenceConfiguration = {
  maxTokens: 1024,
  topP: 0.9,
  temperature: 0.7,
};

export const DefaultAudioInputConfiguration = {
  audioType: "SPEECH" as AudioType,
  encoding: "base64",
  mediaType: "audio/lpcm" as AudioMediaType,
  sampleRateHertz: 24000,
  sampleSizeBits: 16,
  channelCount: 1,
};

export const DefaultToolSchema = JSON.stringify({
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  properties: {},
  required: [],
});

export const DefaultTextConfiguration = {
  mediaType: "text/plain" as TextMediaType,
};

export const DefaultSystemPrompt =
  "You are a warm, friendly, and helpful voice assistant. Give accurate answers that sound " +
  "natural, direct, and human. Start by answering the user's question clearly in 1–2 sentences. " +
  "Then, expand only enough to make the answer understandable, staying within 3–5 short " +
  "sentences total. Avoid sounding like a lecture or essay.";

// Nova Sonic closes a bidirectional stream after 8 minutes. After the soft
// threshold we renew at the next turn boundary; at the hard threshold we renew
// regardless of conversation state.
export const SessionRenewalConfiguration = {
  softThresholdMs: 6 * 60 * 1000,
  hardThresholdMs: 7.5 * 60 * 1000,
  checkIntervalMs: 1000,
  userSilenceMs: 800,
  // Used when user audio produced no model response (e.g. background noise)
  fallbackQuietMs: 5000,
  // Normalized RMS level (0..1) above which input audio is treated as speech
  speechRmsThreshold: 0.02,
  // Budget for the history replayed into the renewed stream
  // (Nova Sonic accepts at most 50KB per message and 200KB in total)
  maxHistoryMessageChars: 4000,
  maxHistoryTotalChars: 40000,
};

export const DefaultAudioOutputConfiguration = {
  ...DefaultAudioInputConfiguration,
  sampleRateHertz: 24000,
  voiceId: "matthew",
};
