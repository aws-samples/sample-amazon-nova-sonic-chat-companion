import {
  BedrockRuntimeClient,
  BedrockRuntimeClientConfig,
  InvokeModelWithBidirectionalStreamCommand,
  InvokeModelWithBidirectionalStreamInput,
} from "@aws-sdk/client-bedrock-runtime";
import {
  NodeHttp2Handler,
  NodeHttp2HandlerOptions,
} from "@smithy/node-http-handler";
import { Provider } from "@smithy/types";
import { Buffer } from "node:buffer";
import { newId } from "./utils/ids";
import { InferenceConfig } from "./types";
import { Subject } from "rxjs";
import { take } from "rxjs/operators";
import { firstValueFrom } from "rxjs";
import {
  DefaultAudioInputConfiguration,
  DefaultAudioOutputConfiguration,
  DefaultSystemPrompt,
  DefaultTextConfiguration,
  NovaSonicModelId,
  SessionRenewalConfiguration,
} from "./consts";
import { ToolRunner } from "./tools/toolRunner";
export interface S2SBidirectionalStreamClientConfig {
  requestHandlerConfig?:
    | NodeHttp2HandlerOptions
    | Provider<NodeHttp2HandlerOptions | void>;
  clientConfig: Partial<BedrockRuntimeClientConfig>;
  inferenceConfig?: InferenceConfig;
}

import * as _logger from "./utils/logger";

const logger = process.env.PROD ? _logger : console;

export class StreamSession {
  private audioBufferQueue: Buffer[] = [];
  private maxQueueSize = 200; // Maximum number of audio chunks to queue
  private isProcessingAudio = false;
  private isActive = true;

  constructor(
    private sessionId: string,
    private client: S2SBidirectionalStreamClient
  ) {}

  // Register event handlers for this specific session
  public onEvent(
    eventType: string,
    handler: (data: any) => void
  ): StreamSession {
    this.client.registerEventHandler(this.sessionId, eventType, handler);
    return this; // For chaining
  }

  public async setupPromptStart(voiceId?: string): Promise<void> {
    this.client.setupPromptStartEvent(this.sessionId, voiceId);
  }

  public async setupSystemPrompt(
    textConfig: typeof DefaultTextConfiguration = DefaultTextConfiguration,
    systemPromptContent: string = DefaultSystemPrompt
  ): Promise<void> {
    this.client.setupSystemPromptEvent(
      this.sessionId,
      textConfig,
      systemPromptContent
    );
  }

  public async setupHistoryData(
    textConfig: typeof DefaultTextConfiguration = DefaultTextConfiguration,
    historyData: { role: string; message: string }[]
  ) {
    this.client.setupHistoryEvent(this.sessionId, textConfig, historyData);
  }

  public async setupStartAudio(
    audioConfig: typeof DefaultAudioInputConfiguration = DefaultAudioInputConfiguration
  ): Promise<void> {
    this.client.setupStartAudioEvent(this.sessionId, audioConfig);
  }

  // Stream audio for this session
  public async streamAudio(audioData: Buffer): Promise<void> {
    // Check queue size to avoid memory issues
    if (this.audioBufferQueue.length >= this.maxQueueSize) {
      // Queue is full, drop oldest chunk
      this.audioBufferQueue.shift();
      logger.log("Audio queue full, dropping oldest chunk");
    }

    // Queue the audio chunk for streaming
    this.audioBufferQueue.push(audioData);
    this.processAudioQueue();
  }

  // Process audio queue for continuous streaming
  private async processAudioQueue() {
    if (
      this.isProcessingAudio ||
      this.audioBufferQueue.length === 0 ||
      !this.isActive
    )
      return;

    this.isProcessingAudio = true;
    try {
      // Process all chunks in the queue, up to a reasonable limit
      let processedChunks = 0;
      const maxChunksPerBatch = 5; // Process max 5 chunks at a time to avoid overload

      while (
        this.audioBufferQueue.length > 0 &&
        processedChunks < maxChunksPerBatch &&
        this.isActive
      ) {
        const audioChunk = this.audioBufferQueue.shift();
        if (audioChunk) {
          await this.client.streamAudioChunk(this.sessionId, audioChunk);
          processedChunks++;
        }
      }
    } finally {
      this.isProcessingAudio = false;

      // If there are still items in the queue, schedule the next processing using setTimeout
      if (this.audioBufferQueue.length > 0 && this.isActive) {
        setTimeout(() => this.processAudioQueue(), 0);
      }
    }
  }
  // Get session ID
  public getSessionId(): string {
    return this.sessionId;
  }

  public async endAudioContent(): Promise<void> {
    if (!this.isActive) return;
    await this.client.sendContentEnd(this.sessionId);
  }

  public async endPrompt(): Promise<void> {
    if (!this.isActive) return;
    await this.client.sendPromptEnd(this.sessionId);
  }

  public async close(): Promise<void> {
    if (!this.isActive) return;

    this.isActive = false;
    this.audioBufferQueue = []; // Clear any pending audio

    await this.client.sendSessionEnd(this.sessionId);
    logger.log(`Session ${this.sessionId} close completed`);
  }
}

export type HistoryMessage = { role: string; message: string };

// A single InvokeModelWithBidirectionalStream connection. A session owns one
// current stream and replaces it when the connection approaches its time limit.
interface StreamState {
  id: number;
  queue: Array<any>;
  queueSignal: Subject<void>;
  closeSignal: Subject<void>;
  promptName: string;
  audioContentId: string;
  isActive: boolean;
  isPromptStartSent: boolean;
  isAudioContentStartSent: boolean;
  startedAt: number;
}

// Conversation state used to find a safe moment to renew the stream
interface TurnState {
  contents: Map<string, { role: string; type: string; stage?: string }>;
  openAssistantContents: Set<string>;
  pendingToolUses: number;
  lastUserSpeechAt: number;
  lastUserTranscriptAt: number;
  lastAssistantEndTurnAt: number;
  lastModelEventAt: number;
}

// Session data type
interface SessionData {
  stream: StreamState;
  nextStreamId: number;
  responseSubject: Subject<any>;
  toolUseContent: any;
  toolUseId: string;
  toolName: string;
  responseHandlers: Map<string, (data: any) => void>;
  inferenceConfig: InferenceConfig;
  isActive: boolean;
  // Setup replayed into a renewed stream
  voiceId?: string;
  systemPrompt?: { textConfig: typeof DefaultTextConfiguration; content: string };
  baseHistory: HistoryMessage[];
  audioConfig?: typeof DefaultAudioInputConfiguration;
  transcript: HistoryMessage[];
  turn: TurnState;
  isRenewing: boolean;
  renewalTimer?: NodeJS.Timeout;
}

export class S2SBidirectionalStreamClient {
  private bedrockRuntimeClient: BedrockRuntimeClient;
  private inferenceConfig: InferenceConfig;
  private activeSessions: Map<string, SessionData> = new Map();
  private sessionLastActivity: Map<string, number> = new Map();
  private sessionCleanupInProgress = new Set<string>();

  constructor(config: S2SBidirectionalStreamClientConfig) {
    const http2Client = new NodeHttp2Handler({
      requestTimeout: 300000,
      sessionTimeout: 300000,
      disableConcurrentStreams: false,
      maxConcurrentStreams: 20,
      ...config.requestHandlerConfig,
    });

    if (!config.clientConfig.credentials) {
      throw new Error("No credentials provided");
    }

    this.bedrockRuntimeClient = new BedrockRuntimeClient({
      ...config.clientConfig,
      credentials: config.clientConfig.credentials,
      region: config.clientConfig.region || "us-east-1",
      requestHandler: http2Client,
    });

    this.inferenceConfig = config.inferenceConfig ?? {
      maxTokens: 1024,
      topP: 0.9,
      temperature: 0.7,
    };
  }

  public isSessionActive(sessionId: string): boolean {
    const session = this.activeSessions.get(sessionId);
    return !!session && session.isActive;
  }

  public getActiveSessions(): string[] {
    return Array.from(this.activeSessions.keys());
  }

  public getLastActivityTime(sessionId: string): number {
    return this.sessionLastActivity.get(sessionId) || 0;
  }

  private updateSessionActivity(sessionId: string): void {
    this.sessionLastActivity.set(sessionId, Date.now());
  }

  public isCleanupInProgress(sessionId: string): boolean {
    return this.sessionCleanupInProgress.has(sessionId);
  }

  // Create a new streaming session
  public createStreamSession(
    sessionId: string = newId(),
    config?: S2SBidirectionalStreamClientConfig
  ): StreamSession {
    if (this.activeSessions.has(sessionId)) {
      throw new Error(`Stream session with ID ${sessionId} already exists`);
    }

    const session: SessionData = {
      stream: this.createStreamState(0),
      nextStreamId: 1,
      responseSubject: new Subject<any>(),
      toolUseContent: null,
      toolUseId: "",
      toolName: "",
      responseHandlers: new Map(),
      inferenceConfig: config?.inferenceConfig ?? this.inferenceConfig,
      isActive: true,
      baseHistory: [],
      transcript: [],
      turn: this.createTurnState(),
      isRenewing: false,
    };

    this.activeSessions.set(sessionId, session);

    return new StreamSession(sessionId, this);
  }

  private createStreamState(id: number): StreamState {
    return {
      id,
      queue: [],
      queueSignal: new Subject<void>(),
      closeSignal: new Subject<void>(),
      promptName: newId(),
      audioContentId: newId(),
      isActive: true,
      isPromptStartSent: false,
      isAudioContentStartSent: false,
      startedAt: Date.now(),
    };
  }

  private createTurnState(): TurnState {
    return {
      contents: new Map(),
      openAssistantContents: new Set(),
      pendingToolUses: 0,
      lastUserSpeechAt: 0,
      lastUserTranscriptAt: 0,
      lastAssistantEndTurnAt: 0,
      lastModelEventAt: 0,
    };
  }

  private async processToolUse(
    toolName: string,
    input: string
  ): Promise<Object> {
    const res = await ToolRunner.getToolRunner().runTool(
      toolName.toLowerCase(),
      JSON.parse(input) ?? {}
    );
    logger.log("Tool result:", res);
    return res as Object;
  }

  // Start the bidirectional stream for a specific session
  public async initiateSession(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session) {
      throw new Error(`Stream session ${sessionId} not found`);
    }

    logger.debug(`Setting up initial events for session ${sessionId}...`);
    this.queueSessionStart(session, session.stream);
    this.startRenewalMonitor(sessionId);
    await this.runStream(sessionId, session.stream);
  }

  private async runStream(sessionId: string, stream: StreamState) {
    const session = this.activeSessions.get(sessionId);
    if (!session) return;

    try {
      logger.log(
        `Starting bidirectional stream #${stream.id} for session ${sessionId}...`
      );

      const response = await this.bedrockRuntimeClient.send(
        new InvokeModelWithBidirectionalStreamCommand({
          modelId: NovaSonicModelId,
          body: this.createStreamAsyncIterable(sessionId, stream),
        })
      );

      logger.log(
        `Stream #${stream.id} established for session ${sessionId}, processing responses...`
      );

      await this.processResponseStream(sessionId, stream, response);
    } catch (error) {
      if (session.stream !== stream) {
        logger.log(
          `Retired stream #${stream.id} of session ${sessionId} ended with error:`,
          error
        );
        return;
      }
      logger.error(`Error in session ${sessionId}:`, error);
      this.dispatchEvent(sessionId, "error", {
        source: "bidirectionalStream",
        error,
      });

      // Make sure to clean up if there's an error
      if (session.isActive) {
        this.closeSession(sessionId);
      }
    }
  }

  private createStreamAsyncIterable(
    sessionId: string,
    stream: StreamState
  ): AsyncIterable<InvokeModelWithBidirectionalStreamInput> {
    const session = this.activeSessions.get(sessionId);
    if (!session) {
      throw new Error(
        `Cannot create async iterable: Session ${sessionId} not found`
      );
    }

    // When the current stream ends the whole session ends; a retired stream
    // ending is expected and does not affect the session.
    const deactivate = () => {
      stream.isActive = false;
      if (session.stream === stream) session.isActive = false;
    };

    let eventCount = 0;

    return {
      [Symbol.asyncIterator]: () => {
        logger.log(
          `AsyncIterable iterator requested for stream #${stream.id} of session ${sessionId}`
        );

        return {
          next: async (): Promise<
            IteratorResult<InvokeModelWithBidirectionalStreamInput>
          > => {
            try {
              if (!stream.isActive || !session.isActive) {
                logger.log(
                  `Iterator closing for stream #${stream.id} of session ${sessionId}, done=true`
                );
                return { value: undefined, done: true };
              }
              // Wait for items in the queue or close signal
              if (stream.queue.length === 0) {
                try {
                  await Promise.race([
                    firstValueFrom(stream.queueSignal.pipe(take(1))),
                    firstValueFrom(stream.closeSignal.pipe(take(1))).then(
                      () => {
                        throw new Error("Stream closed");
                      }
                    ),
                  ]);
                } catch (error) {
                  if (error instanceof Error) {
                    if (
                      error.message === "Stream closed" ||
                      !stream.isActive
                    ) {
                      // This is an expected condition when closing the stream
                      logger.log(
                        `Stream #${stream.id} of session ${sessionId} closed during wait`
                      );
                      return { value: undefined, done: true };
                    }
                  } else {
                    logger.error(`Error on event close`, error);
                  }
                }
              }

              // If queue is still empty or stream is inactive, we're done
              if (stream.queue.length === 0 || !stream.isActive) {
                logger.log(
                  `Queue empty or stream #${stream.id} inactive: ${sessionId}`
                );
                return { value: undefined, done: true };
              }

              const nextEvent = stream.queue.shift();
              eventCount++;
              if (!nextEvent.event.audioInput) {
                logger.log(
                  `Sending event #${eventCount} on stream #${stream.id} for session ${sessionId}: ${JSON.stringify(
                    nextEvent
                  ).substring(0, 100)}...`
                );
              }

              return {
                value: {
                  chunk: {
                    bytes: new TextEncoder().encode(JSON.stringify(nextEvent)),
                  },
                },
                done: false,
              };
            } catch (error) {
              logger.error(`Error in session ${sessionId} iterator:`, error);
              deactivate();
              return { value: undefined, done: true };
            }
          },

          return: async (): Promise<
            IteratorResult<InvokeModelWithBidirectionalStreamInput>
          > => {
            logger.debug(
              `Iterator return() called for stream #${stream.id} of session ${sessionId}`
            );
            deactivate();
            return { value: undefined, done: true };
          },

          throw: async (
            error: any
          ): Promise<
            IteratorResult<InvokeModelWithBidirectionalStreamInput>
          > => {
            logger.error(
              `Iterator throw() called for stream #${stream.id} of session ${sessionId} with error:`,
              error
            );
            deactivate();
            throw error;
          },
        };
      },
    };
  }

  // Process the response stream from AWS Bedrock
  private async processResponseStream(
    sessionId: string,
    stream: StreamState,
    response: any
  ): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session) return;

    try {
      for await (const event of response.body) {
        if (!session.isActive) {
          logger.log(
            `Session ${sessionId} is no longer active, stopping response processing`
          );
          break;
        }

        // A retired stream is drained until it closes, but its output belongs
        // to a conversation state that has moved to the new stream.
        if (session.stream !== stream) continue;

        if (event.chunk?.bytes) {
          try {
            this.updateSessionActivity(sessionId);
            const textResponse = new TextDecoder().decode(event.chunk.bytes);

            try {
              const jsonResponse = JSON.parse(textResponse);
              if (jsonResponse.event?.contentStart) {
                this.trackResponseEvent(
                  session,
                  "contentStart",
                  jsonResponse.event.contentStart
                );
                this.dispatchEvent(
                  sessionId,
                  "contentStart",
                  jsonResponse.event.contentStart
                );
              } else if (jsonResponse.event?.textOutput) {
                this.trackResponseEvent(
                  session,
                  "textOutput",
                  jsonResponse.event.textOutput
                );
                this.dispatchEvent(
                  sessionId,
                  "textOutput",
                  jsonResponse.event.textOutput
                );
              } else if (jsonResponse.event?.audioOutput) {
                session.turn.lastModelEventAt = Date.now();
                this.dispatchEvent(
                  sessionId,
                  "audioOutput",
                  jsonResponse.event.audioOutput
                );
              } else if (jsonResponse.event?.toolUse) {
                this.dispatchEvent(
                  sessionId,
                  "toolUse",
                  jsonResponse.event.toolUse
                );
                logger.debug(
                  `Tool use detected for session ${sessionId}:`,
                  jsonResponse.event
                );
                // Store tool use information for later
                session.toolUseContent = jsonResponse.event.toolUse;
                session.toolUseId = jsonResponse.event.toolUse.toolUseId;
                session.toolName = jsonResponse.event.toolUse.toolName;
                session.turn.pendingToolUses++;
              } else if (
                jsonResponse.event?.contentEnd &&
                jsonResponse.event?.contentEnd?.type === "TOOL"
              ) {
                // Process tool use
                logger.debug(
                  `Processing tool use for session ${sessionId}`,
                  session.toolUseContent
                );

                this.dispatchEvent(sessionId, "toolEnd", {
                  toolUseContent: session.toolUseContent,
                  toolUseId: session.toolUseId,
                  toolName: session.toolName,
                });

                const toolUseId = session.toolUseId;
                try {
                  const externalModelResult = await this.processToolUse(
                    session.toolName,
                    session.toolUseContent.content
                  );

                  this.sendToolResult(
                    sessionId,
                    stream,
                    toolUseId,
                    externalModelResult
                  );

                  this.dispatchEvent(sessionId, "toolResult", {
                    toolUseId,
                    result: externalModelResult,
                  });
                } finally {
                  session.turn.pendingToolUses = Math.max(
                    0,
                    session.turn.pendingToolUses - 1
                  );
                }
              } else {
                // Handle other events
                const eventKeys = Object.keys(jsonResponse.event || {});
                logger.debug(`Event keys for session ${sessionId}:`, eventKeys);
                if (eventKeys.length > 0) {
                  this.trackResponseEvent(
                    session,
                    eventKeys[0],
                    jsonResponse.event[eventKeys[0]]
                  );
                  this.dispatchEvent(
                    sessionId,
                    eventKeys[0],
                    jsonResponse.event[eventKeys[0]]
                  );
                } else if (Object.keys(jsonResponse).length > 0) {
                  this.dispatchEvent(sessionId, "unknown", jsonResponse);
                }
              }
            } catch (e) {
              logger.error(
                `Raw text response for session ${sessionId} (parse error):`,
                textResponse
              );
            }
          } catch (e) {
            logger.error(
              `Error processing response chunk for session ${sessionId}:`,
              e
            );
          }
        } else if (event.modelStreamErrorException) {
          logger.error(
            `Model stream error for session ${sessionId}:`,
            event.modelStreamErrorException
          );
          this.dispatchEvent(sessionId, "error", {
            type: "modelStreamErrorException",
            details: event.modelStreamErrorException,
          });
        } else if (event.internalServerException) {
          logger.error(
            `Internal server error for session ${sessionId}:`,
            event.internalServerException
          );
          this.dispatchEvent(sessionId, "error", {
            type: "internalServerException",
            details: event.internalServerException,
          });
        }
      }

      if (session.stream !== stream) {
        logger.log(
          `Retired stream #${stream.id} of session ${sessionId} completed`
        );
        return;
      }

      logger.debug(
        `Response stream processing complete for session ${sessionId}`
      );
      this.dispatchEvent(sessionId, "streamComplete", {
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      if (session.stream !== stream) {
        logger.log(
          `Retired stream #${stream.id} of session ${sessionId} ended with error:`,
          error
        );
        return;
      }
      logger.error(
        `Error processing response stream for session ${sessionId}:`,
        error
      );
      if (!this.activeSessions.has(sessionId)) {
        logger.error(`Session ${sessionId} not found -likely already closed`);
        return;
      }
      this.dispatchEvent(sessionId, "error", {
        source: "responseStream",
        message: "Error processing response stream",
        details: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Follow the conversation to know when it is safe to renew the stream, and
  // keep a transcript to replay as history into the renewed stream.
  private trackResponseEvent(
    session: SessionData,
    eventType: string,
    data: any
  ): void {
    const turn = session.turn;
    const now = Date.now();
    turn.lastModelEventAt = now;

    switch (eventType) {
      case "contentStart": {
        let stage: string | undefined;
        if (data.additionalModelFields) {
          try {
            stage = JSON.parse(data.additionalModelFields).generationStage;
          } catch {
            // Ignore malformed additional fields
          }
        }
        turn.contents.set(data.contentId, {
          role: data.role,
          type: data.type,
          stage,
        });
        if (data.role === "ASSISTANT") {
          turn.openAssistantContents.add(data.contentId);
        }
        break;
      }
      case "textOutput": {
        const meta = turn.contents.get(data.contentId);
        const role = data.role ?? meta?.role;
        if (role === "USER") turn.lastUserTranscriptAt = now;
        if (
          (role === "USER" || role === "ASSISTANT") &&
          meta?.stage !== "SPECULATIVE" &&
          !isInterruptionMarker(data.content)
        ) {
          this.appendTranscript(session, role, data.content);
        }
        break;
      }
      case "contentEnd": {
        const meta = turn.contents.get(data.contentId);
        turn.contents.delete(data.contentId);
        turn.openAssistantContents.delete(data.contentId);
        if (
          meta?.role === "ASSISTANT" &&
          data.stopReason?.toUpperCase() === "END_TURN"
        ) {
          turn.lastAssistantEndTurnAt = now;
        }
        break;
      }
    }
  }

  private appendTranscript(
    session: SessionData,
    role: string,
    content: string
  ): void {
    if (!content?.trim()) return;
    const last = session.transcript[session.transcript.length - 1];
    if (last && last.role === role) {
      last.message = `${last.message} ${content}`;
    } else {
      session.transcript.push({ role, message: content });
    }
  }

  /**
   * What has been said in the session so far (the history it started with plus
   * its transcript), trimmed like the renewal history. Call before closing it.
   */
  public getConversationHistory(sessionId: string): HistoryMessage[] | undefined {
    const session = this.activeSessions.get(sessionId);
    return session ? this.buildRenewalHistory(session) : undefined;
  }

  // The history replayed into a renewed stream: the history the client sent
  // at the start plus what was said since, trimmed to the most recent turns.
  private buildRenewalHistory(session: SessionData): HistoryMessage[] {
    const { maxHistoryMessageChars, maxHistoryTotalChars } =
      SessionRenewalConfiguration;
    const messages = [...session.baseHistory, ...session.transcript]
      .filter(
        (m) =>
          (m.role === "USER" || m.role === "ASSISTANT") && m.message?.trim()
      )
      .map((m) => ({
        role: m.role,
        message:
          m.message.length > maxHistoryMessageChars
            ? m.message.slice(-maxHistoryMessageChars)
            : m.message,
      }));

    const result: HistoryMessage[] = [];
    let total = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      total += messages[i].message.length;
      if (total > maxHistoryTotalChars) break;
      result.unshift(messages[i]);
    }
    return result;
  }

  private isAtTurnBoundary(session: SessionData): boolean {
    const { userSilenceMs, fallbackQuietMs } = SessionRenewalConfiguration;
    const turn = session.turn;
    const now = Date.now();

    if (turn.pendingToolUses > 0 || turn.openAssistantContents.size > 0) {
      return false;
    }
    if (now - turn.lastUserSpeechAt < userSilenceMs) return false;

    // The model has finished answering everything the user said
    if (turn.lastUserSpeechAt <= turn.lastAssistantEndTurnAt) return true;

    // The user audio produced no transcript and nothing has happened since
    return (
      turn.lastUserTranscriptAt <= turn.lastAssistantEndTurnAt &&
      now - Math.max(turn.lastUserSpeechAt, turn.lastModelEventAt) >
        fallbackQuietMs
    );
  }

  private startRenewalMonitor(sessionId: string): void {
    const session = this.activeSessions.get(sessionId);
    if (!session || session.renewalTimer) return;

    const { checkIntervalMs } = SessionRenewalConfiguration;

    session.renewalTimer = setInterval(() => {
      const current = this.activeSessions.get(sessionId);
      if (!current || !current.isActive) {
        clearInterval(session.renewalTimer);
        return;
      }
      if (
        current.isRenewing ||
        !current.stream.isAudioContentStartSent ||
        current.turn.pendingToolUses > 0
      ) {
        return;
      }

      const { softThresholdMs, hardThresholdMs } = SessionRenewalConfiguration;
      const age = Date.now() - current.stream.startedAt;
      if (age >= hardThresholdMs) {
        this.renewStream(sessionId, "time limit");
      } else if (age >= softThresholdMs && this.isAtTurnBoundary(current)) {
        this.renewStream(sessionId, "turn boundary");
      }
    }, checkIntervalMs);
    session.renewalTimer.unref?.();
  }

  private stopRenewalMonitor(session: SessionData): void {
    if (session.renewalTimer) {
      clearInterval(session.renewalTimer);
      session.renewalTimer = undefined;
    }
  }

  // Replace the session's stream with a new one, replaying the setup and the
  // conversation so far, then close the old stream.
  private async renewStream(sessionId: string, reason: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive || session.isRenewing) return;

    session.isRenewing = true;
    const oldStream = session.stream;
    try {
      const newStream = this.createStreamState(session.nextStreamId++);
      const history = this.buildRenewalHistory(session);

      this.queueSessionStart(session, newStream);
      if (oldStream.isPromptStartSent) {
        this.queuePromptStart(newStream, session.voiceId);
      }
      if (session.systemPrompt) {
        this.queueSystemPrompt(
          newStream,
          session.systemPrompt.textConfig,
          session.systemPrompt.content
        );
      }
      if (history.length > 0) {
        this.queueHistory(newStream, DefaultTextConfiguration, history);
      }
      if (oldStream.isAudioContentStartSent) {
        this.queueAudioContentStart(
          newStream,
          session.audioConfig ?? DefaultAudioInputConfiguration
        );
      }

      // From here on, audio from the client goes to the new stream
      session.stream = newStream;
      session.turn = this.createTurnState();

      logger.log(
        `Renewing stream for session ${sessionId} (${reason}): #${oldStream.id} -> #${newStream.id}, replaying ${history.length} history messages`
      );
      this.dispatchEvent(sessionId, "streamRenewed", {
        reason,
        previousStreamAgeMs: Date.now() - oldStream.startedAt,
        historyMessages: history.length,
      });

      void this.runStream(sessionId, newStream);
      await this.retireStream(oldStream);
    } catch (error) {
      logger.error(`Error renewing stream for session ${sessionId}:`, error);
    } finally {
      session.isRenewing = false;
    }
  }

  private async retireStream(stream: StreamState): Promise<void> {
    if (stream.isAudioContentStartSent) {
      this.enqueue(stream, {
        event: {
          contentEnd: {
            promptName: stream.promptName,
            contentName: stream.audioContentId,
          },
        },
      });
    }
    if (stream.isPromptStartSent) {
      this.enqueue(stream, {
        event: { promptEnd: { promptName: stream.promptName } },
      });
    }
    this.enqueue(stream, { event: { sessionEnd: {} } });

    // Give the iterator time to send the closing events
    await new Promise((resolve) => setTimeout(resolve, 1000));
    this.closeStream(stream);
  }

  private closeStream(stream: StreamState): void {
    if (!stream.isActive) return;
    stream.isActive = false;
    stream.closeSignal.next();
    stream.closeSignal.complete();
  }

  private enqueue(stream: StreamState, event: any): void {
    if (!stream.isActive) return;
    stream.queue.push(event);
    stream.queueSignal.next();
  }

  // Add an event to the current stream of a session
  private addEventToSessionQueue(sessionId: string, event: any): void {
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive) return;

    this.updateSessionActivity(sessionId);
    this.enqueue(session.stream, event);
  }

  private queueSessionStart(session: SessionData, stream: StreamState): void {
    this.enqueue(stream, {
      event: {
        sessionStart: {
          inferenceConfiguration: session.inferenceConfig,
        },
      },
    });
  }

  private queuePromptStart(stream: StreamState, voiceId?: string): void {
    this.enqueue(stream, {
      event: {
        promptStart: {
          promptName: stream.promptName,
          textOutputConfiguration: {
            mediaType: "text/plain",
          },
          audioOutputConfiguration: {
            ...DefaultAudioOutputConfiguration,
            voiceId,
          },
          toolUseOutputConfiguration: {
            mediaType: "application/json",
          },
          toolConfiguration: {
            tools: ToolRunner.getToolRunner().getSpecs(),
          },
        },
      },
    });
    stream.isPromptStartSent = true;
  }

  private queueTextContent(
    stream: StreamState,
    textConfig: typeof DefaultTextConfiguration,
    role: string,
    content: string
  ): void {
    const contentName = newId();
    this.enqueue(stream, {
      event: {
        contentStart: {
          promptName: stream.promptName,
          contentName,
          type: "TEXT",
          role,
          // System prompt and history are context, not live input: with `true`
          // Nova Sonic treats the text as a new user turn and answers it again.
          interactive: false,
          textInputConfiguration: textConfig,
        },
      },
    });
    this.enqueue(stream, {
      event: {
        textInput: {
          promptName: stream.promptName,
          contentName,
          content,
        },
      },
    });
    this.enqueue(stream, {
      event: {
        contentEnd: {
          promptName: stream.promptName,
          contentName,
        },
      },
    });
  }

  private queueSystemPrompt(
    stream: StreamState,
    textConfig: typeof DefaultTextConfiguration,
    content: string
  ): void {
    this.queueTextContent(stream, textConfig, "SYSTEM", content);
  }

  private queueHistory(
    stream: StreamState,
    textConfig: typeof DefaultTextConfiguration,
    history: HistoryMessage[]
  ): void {
    history.forEach((m) =>
      this.queueTextContent(stream, textConfig, m.role, m.message)
    );
  }

  private queueAudioContentStart(
    stream: StreamState,
    audioConfig: typeof DefaultAudioInputConfiguration
  ): void {
    this.enqueue(stream, {
      event: {
        contentStart: {
          promptName: stream.promptName,
          contentName: stream.audioContentId,
          type: "AUDIO",
          role: "USER",
          interactive: true,
          audioInputConfiguration: audioConfig,
        },
      },
    });
    stream.isAudioContentStartSent = true;
  }

  public setupPromptStartEvent(sessionId: string, voiceId?: string): void {
    logger.debug(`Setting up prompt start event for session ${sessionId}...`);
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive) return;
    this.updateSessionActivity(sessionId);
    session.voiceId = voiceId;
    this.queuePromptStart(session.stream, voiceId);
  }

  public setupHistoryEvent(
    sessionId: string,
    textConfig: typeof DefaultTextConfiguration = DefaultTextConfiguration,
    historyContent: HistoryMessage[]
  ) {
    logger.debug(`Setting up history events for session ${sessionId}...`);
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive) return;
    this.updateSessionActivity(sessionId);
    session.baseHistory = historyContent.map((m) => ({
      role: m.role,
      message: m.message,
    }));
    this.queueHistory(session.stream, textConfig, historyContent);
  }

  public setupSystemPromptEvent(
    sessionId: string,
    textConfig: typeof DefaultTextConfiguration = DefaultTextConfiguration,
    systemPromptContent: string = DefaultSystemPrompt
  ): void {
    logger.debug(`Setting up systemPrompt events for session ${sessionId}...`);
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive) return;
    this.updateSessionActivity(sessionId);
    session.systemPrompt = { textConfig, content: systemPromptContent };
    this.queueSystemPrompt(session.stream, textConfig, systemPromptContent);
  }

  public setupStartAudioEvent(
    sessionId: string,
    audioConfig: typeof DefaultAudioInputConfiguration = DefaultAudioInputConfiguration
  ): void {
    logger.debug(
      `Setting up startAudioContent event for session ${sessionId}...`
    );
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive) return;
    this.updateSessionActivity(sessionId);
    session.audioConfig = audioConfig;
    logger.debug(`Using audio content ID: ${session.stream.audioContentId}`);
    this.queueAudioContentStart(session.stream, audioConfig);
    logger.debug(`Initial events setup complete for session ${sessionId}`);
  }

  // Stream an audio chunk for a session
  public async streamAudioChunk(
    sessionId: string,
    audioData: Buffer
  ): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive || !session.stream.audioContentId) {
      throw new Error(`Invalid session ${sessionId} for audio streaming`);
    }

    if (isSpeech(audioData)) {
      session.turn.lastUserSpeechAt = Date.now();
    }

    this.addEventToSessionQueue(sessionId, {
      event: {
        audioInput: {
          promptName: session.stream.promptName,
          contentName: session.stream.audioContentId,
          content: audioData.toString("base64"),
        },
      },
    });
  }

  // Send tool result back to the stream that requested it
  private sendToolResult(
    sessionId: string,
    stream: StreamState,
    toolUseId: string,
    result: any
  ): void {
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.isActive) return;
    if (session.stream !== stream || !stream.isActive) {
      logger.log(
        `Dropping tool result ${toolUseId} for retired stream #${stream.id} of session ${sessionId}`
      );
      return;
    }

    logger.debug(
      `Sending tool result for session ${sessionId}, tool use ID: ${toolUseId}`
    );
    this.updateSessionActivity(sessionId);
    const contentId = newId();

    this.enqueue(stream, {
      event: {
        contentStart: {
          promptName: stream.promptName,
          contentName: contentId,
          interactive: false,
          type: "TOOL",
          role: "TOOL",
          toolResultInputConfiguration: {
            toolUseId: toolUseId,
            type: "TEXT",
            textInputConfiguration: {
              mediaType: "text/plain",
            },
          },
        },
      },
    });

    const resultContent =
      typeof result === "string" ? result : JSON.stringify(result);
    this.enqueue(stream, {
      event: {
        toolResult: {
          promptName: stream.promptName,
          contentName: contentId,
          content: resultContent,
        },
      },
    });

    this.enqueue(stream, {
      event: {
        contentEnd: {
          promptName: stream.promptName,
          contentName: contentId,
        },
      },
    });

    logger.debug(`Tool result sent for session ${sessionId}`);
  }

  public async sendContentEnd(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.stream.isAudioContentStartSent) return;

    this.addEventToSessionQueue(sessionId, {
      event: {
        contentEnd: {
          promptName: session.stream.promptName,
          contentName: session.stream.audioContentId,
        },
      },
    });

    // Wait to ensure it's processed
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  public async sendPromptEnd(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session || !session.stream.isPromptStartSent) return;

    this.addEventToSessionQueue(sessionId, {
      event: {
        promptEnd: {
          promptName: session.stream.promptName,
        },
      },
    });

    // Wait to ensure it's processed
    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  public async sendSessionEnd(sessionId: string): Promise<void> {
    const session = this.activeSessions.get(sessionId);
    if (!session) return;

    this.stopRenewalMonitor(session);
    this.addEventToSessionQueue(sessionId, {
      event: {
        sessionEnd: {},
      },
    });

    // Wait to ensure it's processed
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Now it's safe to clean up
    session.isActive = false;
    this.closeStream(session.stream);
    this.activeSessions.delete(sessionId);
    this.sessionLastActivity.delete(sessionId);
    logger.debug(
      `Session ${sessionId} closed and removed from active sessions`
    );
  }

  // Register an event handler for a session
  public registerEventHandler(
    sessionId: string,
    eventType: string,
    handler: (data: any) => void
  ): void {
    const session = this.activeSessions.get(sessionId);
    if (!session) {
      throw new Error(`Session ${sessionId} not found`);
    }
    session.responseHandlers.set(eventType, handler);
  }

  // Dispatch an event to registered handlers
  private dispatchEvent(sessionId: string, eventType: string, data: any): void {
    const session = this.activeSessions.get(sessionId);
    if (!session) return;

    const handler = session.responseHandlers.get(eventType);
    if (handler) {
      try {
        handler(data);
      } catch (e) {
        logger.error(
          `Error in ${eventType} handler for session ${sessionId}:`,
          e
        );
      }
    }

    // Also dispatch to "any" handlers
    const anyHandler = session.responseHandlers.get("any");
    if (anyHandler) {
      try {
        anyHandler({ type: eventType, data });
      } catch (e) {
        logger.error(`Error in 'any' handler for session ${sessionId}:`, e);
      }
    }
  }

  public async closeSession(sessionId: string): Promise<void> {
    if (this.sessionCleanupInProgress.has(sessionId)) {
      logger.debug(
        `Cleanup already in progress for session ${sessionId}, skipping`
      );
      return;
    }
    this.sessionCleanupInProgress.add(sessionId);
    try {
      logger.log(`Starting close process for session ${sessionId}`);
      await this.sendContentEnd(sessionId);
      await this.sendPromptEnd(sessionId);
      await this.sendSessionEnd(sessionId);
      logger.log(`Session ${sessionId} cleanup complete`);
    } catch (error) {
      logger.error(
        `Error during closing sequence for session ${sessionId}:`,
        error
      );

      // Ensure cleanup happens even if there's an error
      const session = this.activeSessions.get(sessionId);
      if (session) {
        this.stopRenewalMonitor(session);
        session.isActive = false;
        this.closeStream(session.stream);
        this.activeSessions.delete(sessionId);
        this.sessionLastActivity.delete(sessionId);
      }
    } finally {
      // Always clean up the tracking set
      this.sessionCleanupInProgress.delete(sessionId);
    }
  }

  public forceCloseSession(sessionId: string): void {
    if (
      this.sessionCleanupInProgress.has(sessionId) ||
      !this.activeSessions.has(sessionId)
    ) {
      logger.log(`Session ${sessionId} already being cleaned up or not active`);
      return;
    }

    this.sessionCleanupInProgress.add(sessionId);
    try {
      const session = this.activeSessions.get(sessionId);
      if (!session) return;

      logger.log(`Force closing session ${sessionId}`);

      // Immediately mark as inactive and clean up resources
      this.stopRenewalMonitor(session);
      session.isActive = false;
      this.closeStream(session.stream);
      this.activeSessions.delete(sessionId);
      this.sessionLastActivity.delete(sessionId);

      logger.log(`Session ${sessionId} force closed`);
    } finally {
      this.sessionCleanupInProgress.delete(sessionId);
    }
  }
}

// Nova Sonic marks the transcript of an interrupted response with this payload
function isInterruptionMarker(content: string): boolean {
  if (!content?.trimStart().startsWith("{")) return false;
  try {
    return JSON.parse(content)?.interrupted === true;
  } catch {
    return false;
  }
}

// 16-bit little-endian mono PCM is treated as speech above an RMS threshold
function isSpeech(audio: Buffer): boolean {
  const samples = Math.floor(audio.length / 2);
  if (samples === 0) return false;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const s = audio.readInt16LE(i * 2) / 32768;
    sum += s * s;
  }
  return Math.sqrt(sum / samples) > SessionRenewalConfiguration.speechRmsThreshold;
}
