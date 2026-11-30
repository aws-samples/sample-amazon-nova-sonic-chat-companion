import express from "express";
import http from "http";
import path from "path";
import { Server, Socket } from "socket.io";
import { fromIni, fromNodeProviderChain } from "@aws-sdk/credential-providers";
import { S2SBidirectionalStreamClient, StreamSession, type HistoryMessage } from "./client";
import { Buffer } from "node:buffer";
import * as _logger from "./utils/logger";
import fs from "fs-extra";
import { WaveFile } from "wavefile";
import { read, write } from "node:fs";
import { promises as fsPromises } from "fs";
import mcpRoutes from "./routes/mcpRoutes";
import { MCPToolLoader } from "./tools/mcpToolLoader";
import { loadAppSecrets } from "./bootstrap";
import { newId } from "./utils/ids";
import { WARMUP_PATH, WARMUP_TYPE_HEADER, warmUp } from "./warmup";
import { monitorEventLoopDelay, type IntervalHistogram } from "perf_hooks";
import {
  RestoreDetector,
  SessionMetrics,
  markUpgrade,
  sanitizeClientMetrics,
  upgradeTimings,
} from "./sessionMetrics";
import {
  AGENTCORE_WS_PATH,
  AgentCoreWebSocketServer,
  fitToFrameLimit,
  installUpgradeUrlShim,
  isAgentCoreRuntime,
  primeForSnapshot,
} from "./agentcore";

const logger = process.env.PROD ? _logger : console;

// Create recordings directory if it doesn't exist
const RECORDINGS_DIR = path.join(__dirname, "../recordings");
fs.ensureDirSync(RECORDINGS_DIR);
logger.log(`Audio recordings will be saved to: ${RECORDINGS_DIR}`);

let tempCircularAudioOutBuffer: Buffer = Buffer.alloc(2000000, 0);
let readOffset = 0;
let writeEnd = 0;

// Audio recorder class to handle session recordings
class AudioRecorder {
  private sessionId: string;
  private inputChunks: Buffer[] = [];
  private outputChunks: Buffer[] = [];
  private recordingPath: string;
  private isRecording: boolean = false;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    this.recordingPath = path.join(
      RECORDINGS_DIR,
      `session-${timestamp}-${sessionId}.wav`
    );
    this.isRecording = process.env.ENABLE_RECORDING ? true : false;
    logger.log(`Created audio recorder for session ${sessionId}`);
  }

  // Record audio input (from user)
  recordInput(audioBuffer: Buffer): void {
    if (this.isRecording) {
      this.inputChunks.push(audioBuffer);
      const _output = tempCircularAudioOutBuffer.subarray(
        readOffset,
        readOffset + audioBuffer.length
      );
      const tempBuf = Buffer.alloc(_output.length, _output);
      this.outputChunks.push(tempBuf);
      _output.fill(0);
      readOffset += audioBuffer.length;
      if (readOffset >= writeEnd) {
        readOffset = 0;
        writeEnd = 0;
      }
    }
  }

  // Record audio output (from AI)
  recordOutput(audioBuffer: Buffer): void {
    if (this.isRecording) {
      this.outputChunks.push(audioBuffer);
    }
  }

  // Save the recording to a WAV file with 2 channels
  async saveRecording(): Promise<void> {
    if (
      !this.isRecording ||
      (this.inputChunks.length === 0 && this.outputChunks.length === 0)
    ) {
      logger.log(`No audio data to save for session ${this.sessionId}`);
      return;
    }

    try {
      // Create a new WAV file
      const wav = new WaveFile();

      // Process input chunks (16-bit PCM)
      let inputSamples: Int16Array | null = null;
      if (this.inputChunks.length > 0) {
        // Concatenate all input chunks
        const inputBuffer = Buffer.concat(this.inputChunks);

        // Convert to Int16Array (2 bytes per sample)
        inputSamples = new Int16Array(inputBuffer.length / 2);
        for (let i = 0; i < inputBuffer.length; i += 2) {
          // Little-endian conversion (LSB first)
          inputSamples[i / 2] = inputBuffer[i] | (inputBuffer[i + 1] << 8);
        }
      }

      // Process output chunks (also 16-bit PCM)
      let outputSamples: Int16Array | null = null;
      if (this.outputChunks.length > 0) {
        // Concatenate all output chunks
        const outputBuffer = Buffer.concat(this.outputChunks);

        // Convert to Int16Array (2 bytes per sample)
        outputSamples = new Int16Array(outputBuffer.length / 2);
        for (let i = 0; i < outputBuffer.length; i += 2) {
          // Little-endian conversion (LSB first)
          outputSamples[i / 2] = outputBuffer[i] | (outputBuffer[i + 1] << 8);
        }
      }

      // Determine the maximum length of both channels
      const inputLength = inputSamples ? inputSamples.length : 0;
      const outputLength = outputSamples ? outputSamples.length : 0;
      const maxLength = Math.max(inputLength, outputLength);

      // Create interleaved stereo samples
      const stereoSamples = new Int16Array(maxLength * 2);

      // Copy input audio to left channel (channel 0)
      if (inputSamples) {
        for (let i = 0; i < inputSamples.length; i++) {
          stereoSamples[i * 2] = inputSamples[i];
        }
      }

      // Copy output audio to right channel (channel 1)
      if (outputSamples) {
        for (let i = 0; i < outputSamples.length; i++) {
          stereoSamples[i * 2 + 1] = outputSamples[i];
        }
      }

      // Set up the WAV file format (16-bit PCM, 24000 Hz, 2 channels)
      wav.fromScratch(2, 24000, "16", stereoSamples);

      // Write the WAV file
      await fs.writeFile(this.recordingPath, Buffer.from(wav.toBuffer()));
      logger.log(
        `Saved audio recording for session ${this.sessionId} to ${this.recordingPath}`
      );

      // Clear the buffers
      this.inputChunks = [];
      this.outputChunks = [];
      this.isRecording = false;
    } catch (err) {
      logger.error(
        `Error saving audio recording for session ${this.sessionId}:`,
        err
      );
    }
  }

  // Stop recording
  stopRecording(): void {
    this.isRecording = false;
  }
}

// Map to store audio recorders for each session
const audioRecorders = new Map<string, AudioRecorder>();
// Configure AWS credentials

const AWS_PROFILE_NAME = process.env.AWS_PROFILE || "bedrock-test";

// Create Express app and HTTP server
const app = express();
const server = http.createServer(app);
const AGENTCORE = isAgentCoreRuntime();
if (AGENTCORE) installUpgradeUrlShim(server);
const io = new Server(
  server,
  AGENTCORE
    ? {
        // AgentCore Runtime only forwards WebSocket upgrades to /ws.
        path: AGENTCORE_WS_PATH,
        transports: ["websocket"],
        wsEngine: AgentCoreWebSocketServer,
      }
    : {}
);

// Behind AgentCore one runtime session (one microVM, one process) is one chat, so the
// process keeps the chat's history across conversations and reconnects.
let chatMemory: HistoryMessage[] = [];
const rememberConversation = (bedrockSessionId: string) => {
  if (!AGENTCORE) return;
  const history = bedrockClient.getConversationHistory(bedrockSessionId);
  if (history) chatMemory = history;
};
const recalledConversation = (): HistoryMessage[] => (AGENTCORE ? chatMemory : []);

// Connection start-up metrics (see sessionMetrics.ts). Without METRICS_NAMESPACE they're only logged.
const sessionMetrics = new SessionMetrics(logger);
// Created before the V2 snapshot, so it can tell when this process was restored.
const restoreDetector = new RestoreDetector();
let secretsLoadMs: number | undefined;
let firstConnectionSeen = false;
// Diagnostics for the first connection after a restore: modules loaded since the
// upgrade arrived (code read from the image) and the longest event-loop stall.
let modulesAtFirstUpgrade: Set<string> | undefined;
let loopDelay: IntervalHistogram | undefined;

if (AGENTCORE) {
  // Don't let Engine.IO draw session IDs from a random pool that could predate the V2 snapshot.
  io.engine.generateId = () => newId();

  // AgentCore Runtime V2 starts each session from a snapshot taken once the server is healthy.
  // Load what can change between deployments (API keys, MCP tools and their OAuth tokens)
  // after the restore, once per session, before the first client is accepted.
  let prepared: Promise<void> | undefined;
  const prepareSession = () =>
    (prepared ??= (async () => {
      const secretsStart = Date.now();
      const keys = await loadAppSecrets();
      secretsLoadMs = Date.now() - secretsStart;
      logger.log(`Loaded ${keys.length} settings from Secrets Manager`);
      // Register MCP tools before accepting the client: the session's handlers must run
      // in arrival order (promptStart opens the prompt that systemPrompt/audio refer to),
      // so they can't wait for tools themselves.
      const mcpStart = Date.now();
      await MCPToolLoader.getInstance()
        .initializeMCPTools()
        .catch((err) => logger.error("Error initializing MCP tools:", err));
      sessionMetrics.publish("server-mcp", {}, { McpInitMs: Date.now() - mcpStart });
    })().catch((err) => {
      prepared = undefined; // retry on the next connection
      throw err;
    }));
  // Start as soon as a client's upgrade arrives, overlapping the WebSocket handshake.
  server.prependListener("upgrade", (req: http.IncomingMessage) => {
    markUpgrade(req);
    restoreDetector.check();
    if (!modulesAtFirstUpgrade) {
      modulesAtFirstUpgrade = new Set(Object.keys(require.cache));
      loopDelay = monitorEventLoopDelay({ resolution: 10 });
      loopDelay.enable();
    }
    prepareSession().catch(() => {});
  });
  restoreDetector.start();
  primeForSnapshot();

  // V2 build warmup hook. Only AgentCore calls it: the runtime endpoint doesn't route
  // this path, and session endpoints reject lifecycle hook routes.
  app.post(WARMUP_PATH, async (req, res) => {
    const type = String(req.headers[WARMUP_TYPE_HEADER] ?? "memory");
    const result = await warmUp(type);
    logger.log(`warmup ${JSON.stringify(result)}`);
    res.status(200).json({ ok: true });
  });

  io.use((_socket, next) => {
    prepareSession().then(
      () => next(),
      (err) => {
        logger.error("Session preparation failed:", err);
        next(new Error("Server is not ready"));
      }
    );
  });
}

// Behind AgentCore, keep every frame under the platform's 64 KB limit.
const emitToClient = (socket: Socket, event: string, data?: unknown) => {
  if (!AGENTCORE) {
    socket.emit(event, data);
    return;
  }
  for (const payload of fitToFrameLimit(event, data)) socket.emit(event, payload);
};

let audioInputEventLastMinute = new Array(60).fill(0);

// The default chain covers ECS task roles and the AgentCore Runtime execution role.
const provider = process.env.PROD
  ? fromNodeProviderChain()
  : fromIni({ profile: AWS_PROFILE_NAME });
// Create the AWS Bedrock client
const bedrockClient = new S2SBidirectionalStreamClient({
  requestHandlerConfig: {
    maxConcurrentStreams: 10,
  },
  clientConfig: {
    region: process.env.AWS_REGION || "us-east-1",
    credentials: provider,
  },
  inferenceConfig: {
    temperature: 0.7,
    maxTokens: 1024,
    topP: 0.9,
  },
});

setInterval(() => {
  audioInputEventLastMinute.shift();
  audioInputEventLastMinute.push(0);
}, 1000);

setInterval(() => {
  logger.debug(
    "Audio input events in the last 60 seconds: ",
    JSON.stringify(audioInputEventLastMinute)
  );
}, 60000);

// Function to clean up recordings older than 24 hours
async function cleanupOldRecordings(): Promise<void> {
  try {
    logger.log("Starting cleanup of old recordings...");

    // Get all files in the recordings directory
    const files = await fsPromises.readdir(RECORDINGS_DIR);
    const now = Date.now();
    const twentyFourHoursInMs = 24 * 60 * 60 * 1000;
    let deletedCount = 0;

    // Process each file
    for (const file of files) {
      if (!file.endsWith(".wav")) continue;

      const filePath = path.join(RECORDINGS_DIR, file);

      // Get file stats to check creation time
      const stats = await fsPromises.stat(filePath);
      const fileAge = now - stats.mtime.getTime();

      // If file is older than 24 hours, delete it
      if (fileAge > twentyFourHoursInMs) {
        await fsPromises.unlink(filePath);
        deletedCount++;
        logger.log(`Deleted old recording: ${file}`);
      }
    }

    logger.log(`Cleanup complete. Deleted ${deletedCount} old recordings.`);
  } catch (err) {
    logger.error("Error cleaning up old recordings:", err);
  }
}

// Periodically check for and close inactive sessions (every minute)
// Sessions with no activity for over 5 minutes will be force closed
setInterval(() => {
  logger.log("Session cleanup check");
  const now = Date.now();

  // Check all active sessions
  bedrockClient.getActiveSessions().forEach((sessionId) => {
    const lastActivity = bedrockClient.getLastActivityTime(sessionId);

    // If no activity for 5 minutes, force close
    if (now - lastActivity > 5 * 60 * 1000) {
      logger.log(
        `Closing inactive session after 5 minutes of inactivity`,
        sessionId
      );
      try {
        bedrockClient.forceCloseSession(sessionId);
      } catch (err) {
        logger.error(`Error force closing inactive session ${sessionId}:`, err);
      }
    }
  });
}, 60000);

// Run recording cleanup every hour
setInterval(cleanupOldRecordings, 60 * 60 * 1000);

setInterval(
  () => {
    const connectionCount = io.sockets.sockets.size;
    logger.log("Active socket connections", connectionCount);
  },
  process.env.PROD !== undefined ? 60000 : 10000
);

// Enable JSON body parsing for API routes
app.use(express.json());

// Mount MCP routes
app.use("/api/mcp", mcpRoutes);

// Serve static files from the public directory
app.use(express.static(path.join(__dirname, "../public")));

// Socket.IO connection handler
io.on("connection", (socket) => {
  logger.log("New client connected:", socket.id);

  // Create a unique session ID for this client
  const sessionId = socket.id;

  if (AGENTCORE) {
    const timings = upgradeTimings(socket.request);
    const first = !firstConnectionSeen;
    firstConnectionSeen = true;
    const { restoredAt, snapshotGapMs } = restoreDetector;
    let lateModules: string[] = [];
    let eventLoopMaxDelayMs: number | undefined;
    if (first && modulesAtFirstUpgrade && loopDelay) {
      lateModules = Object.keys(require.cache).filter((m) => !modulesAtFirstUpgrade!.has(m));
      eventLoopMaxDelayMs = loopDelay.max / 1e6;
      loopDelay.disable();
    }
    sessionMetrics.publish(
      "server",
      { Connection: first ? "first" : "later" },
      {
        RestoreToUpgradeMs:
          first && restoredAt !== undefined && timings ? timings.upgradeAt - restoredAt : undefined,
        ReadinessGateMs: timings?.gateMs,
        SecretsLoadMs: first ? secretsLoadMs : undefined,
        UpgradeToConnectedMs: timings ? Date.now() - timings.upgradeAt : undefined,
        EventLoopMaxDelayMs: eventLoopMaxDelayMs,
      },
      {
        restored: restoredAt !== undefined,
        snapshotGapMs,
        gate: timings?.gateResult,
        lateModules: first ? lateModules.length : undefined,
        lateModuleSample: first
          ? lateModules.slice(0, 15).map((m) => m.replace(/^.*node_modules\//, ""))
          : undefined,
      }
    );
  }

  // Clients report how long the connection took from their side.
  socket.on("clientMetrics", (data) => {
    const reported = sanitizeClientMetrics(data);
    if (reported) {
      sessionMetrics.publish(
        "client",
        { Client: reported.client, Connection: reported.connection },
        reported.values
      );
    }
  });

  // One connection can carry several conversations (each time the user starts the mic).
  // "sessionStart" opens a new Bedrock stream; the handlers below are registered once
  // and act on the current stream.
  let session: StreamSession | undefined;
  let turnId: string | undefined;
  let turnCount = 0;
  let historySent = false;

  const reportError = (message: string, err: unknown) => {
    logger.error(`${message}:`, err);
    socket.emit("error", {
      message,
      details: err instanceof Error ? err.message : String(err),
    });
  };

  // Ends the current Bedrock stream and keeps what was said for the next one.
  const endConversation = async (reason: string) => {
    const current = session;
    const id = turnId;
    if (!current || !id) return;
    session = undefined;
    turnId = undefined;
    rememberConversation(id);

    const recorder = audioRecorders.get(id);
    if (recorder) {
      await recorder.saveRecording();
      audioRecorders.delete(id);
    }
    if (!bedrockClient.isSessionActive(id)) return;
    try {
      await Promise.race([
        (async () => {
          await current.endAudioContent();
          await current.endPrompt();
          await current.close();
        })(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Session cleanup timeout")), 3000)
        ),
      ]);
      logger.log(`Conversation ${id} ended (${reason})`);
    } catch (err) {
      logger.error(`Error ending conversation ${id}:`, err);
      try {
        bedrockClient.forceCloseSession(id);
      } catch (e) {
        logger.error(`Failed even force close for session: ${id}`, e);
      }
    }
  };

  socket.on("sessionStart", () => {
    if (session) void endConversation("restarted");
    turnCount += 1;
    const id = `${sessionId}-${turnCount}`;
    let current: StreamSession;
    try {
      current = bedrockClient.createStreamSession(id);
      bedrockClient.initiateSession(id);
    } catch (err) {
      reportError("Failed to initialize session", err);
      return;
    }
    session = current;
    turnId = id;
    historySent = false;
    tempCircularAudioOutBuffer.fill(0);
    readOffset = 0;
    writeEnd = 0;

    current.onEvent("contentStart", (data) => {
      logger.debug("contentStart:", data);
      emitToClient(socket, "contentStart", data);
    });
    current.onEvent("textOutput", (data) => {
      logger.debug("Text output:", data.content.substring(0, 50) + "...");
      emitToClient(socket, "textOutput", data);
    });
    current.onEvent("audioOutput", (data) => {
      if (process.env.PROD === undefined) process.stdout.write("#");
      const recorder = audioRecorders.get(id);
      if (recorder && data.content) {
        try {
          const audioBuffer = Buffer.from(data.content, "base64");
          audioBuffer.copy(tempCircularAudioOutBuffer, writeEnd);
          writeEnd += audioBuffer.length;
        } catch (err) {
          logger.error("Error processing AI audio for recording:", err);
        }
      }
      emitToClient(socket, "audioOutput", data);
    });
    current.onEvent("error", (data) => {
      logger.error("Error in session:", data);
      emitToClient(socket, "error", data);
    });
    current.onEvent("toolUse", (data) => {
      logger.log("Tool use detected:", data.toolName);
      emitToClient(socket, "toolUse", data);
    });
    current.onEvent("toolResult", (data) => {
      logger.log("Tool result received");
      emitToClient(socket, "toolResult", data);
    });
    current.onEvent("contentEnd", (data) => {
      logger.debug("Content end received");
      if (data.stopReason === "INTERRUPTED") {
        tempCircularAudioOutBuffer.fill(0);
        readOffset = 0;
        writeEnd = 0;
      }
      emitToClient(socket, "contentEnd", data);
    });
    current.onEvent("streamComplete", () => {
      logger.log("Stream completed for client:", socket.id);
      rememberConversation(id);
      if (turnId === id) {
        session = undefined;
        turnId = undefined;
      }
      socket.emit("streamComplete");
    });
    current.onEvent("streamRenewed", (data) => {
      logger.log("Stream renewed for client:", socket.id, data);
      emitToClient(socket, "streamRenewed", data);
    });
  });

  // The setup handlers queue their events synchronously, in arrival order: promptStart
  // must reach Bedrock before the systemPrompt, history and audio that refer to it.
  socket.on("audioInput", (audioData) => {
    const current = session;
    const id = turnId;
    if (!current || !id) return;
    try {
      const audioBuffer =
        typeof audioData === "string"
          ? Buffer.from(audioData, "base64")
          : Buffer.from(audioData);
      audioInputEventLastMinute[audioInputEventLastMinute.length - 1] =
        audioInputEventLastMinute.at(-1) + 1;
      if (!audioRecorders.has(id)) audioRecorders.set(id, new AudioRecorder(id));
      audioRecorders.get(id)?.recordInput(audioBuffer);
      current.streamAudio(audioBuffer).catch((err) => reportError("Error processing audio", err));
    } catch (err) {
      reportError("Error processing audio", err);
    }
  });

  socket.on("promptStart", (params?: { voiceId?: string }) => {
    logger.log(`Prompt start received with voice ${params?.voiceId ?? "NONE"}`);
    session?.setupPromptStart(params?.voiceId).catch((err) => reportError("Error processing prompt start", err));
  });

  socket.on("systemPrompt", (data) => {
    logger.log("System prompt received", data);
    session?.setupSystemPrompt(undefined, data).catch((err) => reportError("Error processing system prompt", err));
  });

  // Behind AgentCore the server remembers the chat; the client's copy is only used
  // when this runtime session has nothing yet (a new chat, or a replaced microVM).
  const conversationHistory = (fromClient: unknown) => {
    const remembered = recalledConversation();
    if (remembered.length) return remembered;
    return Array.isArray(fromClient) ? fromClient : [];
  };

  socket.on("history", (historyData) => {
    if (!session) return;
    const history = conversationHistory(historyData);
    logger.log(
      `History: ${history.length} messages (${recalledConversation().length ? "remembered" : "from client"})`
    );
    historySent = true;
    if (history.length) {
      session.setupHistoryData(undefined, history).catch((err) => reportError("Error processing history", err));
    }
  });

  socket.on("audioStart", (data) => {
    logger.log("Audio start received", data);
    if (!session) return;
    if (!historySent) {
      // Clients may skip "history" on a new chat; still give the stream what we remember.
      historySent = true;
      const history = recalledConversation();
      if (history.length) {
        logger.log(`History: ${history.length} messages (remembered)`);
        session.setupHistoryData(undefined, history).catch((err) => reportError("Error processing history", err));
      }
    }
    session.setupStartAudio().catch((err) => reportError("Error processing audio start", err));
  });

  socket.on("stopAudio", async () => {
    logger.log("Stop audio requested, beginning proper shutdown sequence");
    await endConversation("stopped");
  });

  socket.on("disconnect", async () => {
    logger.log("Client disconnected:", socket.id);
    await endConversation("disconnected");
  });
});

// AgentCore Runtime health check. HealthyBusy keeps the session alive while a client is connected.
app.get("/ping", (req, res) => {
  res.status(200).json({
    status: io.sockets.sockets.size > 0 ? "HealthyBusy" : "Healthy",
    time_of_last_update: Math.floor(Date.now() / 1000),
  });
});

// Health check endpoint
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok", timestamp: new Date().toISOString() });
});

// Recordings endpoint - get all recordings or a specific one by session ID
app.get("/recordings", (req, res) => {
  try {
    const sessionId = req.query.id as string;

    // If session ID is provided, return that specific recording
    if (sessionId) {
      // List all files in the recordings directory
      const files = fs.readdirSync(RECORDINGS_DIR);

      // Find the recording file that contains the session ID
      const recordingFile = files.find((file) => file.includes(sessionId));

      if (!recordingFile) {
        res
          .status(404)
          .json({ error: "Recording not found for the specified session ID" });
      }

      const filePath = path.join(RECORDINGS_DIR, recordingFile!);
      res.sendFile(filePath);
      return;
    }

    // If no session ID provided, return a list of all recordings with metadata
    const files = fs.readdirSync(RECORDINGS_DIR);
    const recordings = files
      .filter((file) => file.endsWith(".wav") && !file.includes("/"))
      .map((file) => {
        const filePath = path.join(RECORDINGS_DIR, file);
        const stats = fs.statSync(filePath);

        // Extract session ID from filename
        // Format: session-timestamp-sessionId.wav
        const sessionIdMatch = file.match(/session-.*?-(.*?)\.wav$/);
        const extractedSessionId = sessionIdMatch
          ? sessionIdMatch[1]
          : "unknown";

        return {
          filename: file,
          sessionId: extractedSessionId,
          path: filePath,
          size: stats.size,
          createdAt: stats.birthtime,
          modifiedAt: stats.mtime,
        };
      });
    res.status(200).json(recordings);
  } catch (err) {
    logger.error("Error handling recordings request:", err);
    res.status(500).json({ error: "Failed to retrieve recordings" });
  }
});

app.post("/oauth2/idpresponse", (req, res) => {
  logger.log("Received IDP response");
  res.redirect("/");
});

app.get("/oauth2/idpresponse", (req, res) => {
  logger.log("Received IDP response");
  res.redirect("/");
});

app.get("/oauth2/authorize", (req, res) => {
  logger.log("Received authorize request");
  res.redirect("/");
});

app.get("/stats", (req, res) => {
  res.status(200).json({ audioInputEventLastMinute });
});

// Start the server
const PORT = Number(process.env.PORT || (AGENTCORE ? 8080 : 3000));
// Loopback unless told otherwise; container images set HOST=0.0.0.0.
const HOST = process.env.HOST || "127.0.0.1";

// Initialize MCP tools on startup
const initializeServer = async () => {
  try {
    logger.log("Initializing server...");

    // Run initial cleanup
    await cleanupOldRecordings().catch((err) => {
      logger.error("Error during initial recordings cleanup:", err);
    });

    // Initialize MCP tools (on AgentCore, per session after the snapshot restore instead)
    if (AGENTCORE) return;
    const mcpLoader = MCPToolLoader.getInstance();
    await mcpLoader.initializeMCPTools().catch((err) => {
      logger.error("Error initializing MCP tools:", err);
      // Don't fail server startup if MCP tools fail to load
    });

    logger.log("Server initialization complete");
  } catch (err) {
    logger.error("Error during server initialization:", err);
  }
};

// Start server and initialize
server.listen(PORT, HOST, async () => {
  logger.log(`Server listening on ${HOST}:${PORT}`);
  logger.log(
    `Open http://localhost:${PORT} in your browser to access the application`
  );

  // Initialize after server starts
  await initializeServer();
});

const shutdown = async () => {
  logger.log("Shutting down server...");

  const forceExitTimer = setTimeout(() => {
    logger.error("Forcing server shutdown after timeout");
    process.exit(1);
  }, 5000);

  try {
    // Save all active recordings
    logger.log(`Saving ${audioRecorders.size} active recordings...`);
    await Promise.all(
      Array.from(audioRecorders.entries()).map(
        async ([sessionId, recorder]) => {
          try {
            await recorder.saveRecording();
            logger.log(
              `Saved recording for session ${sessionId} during shutdown`
            );
          } catch (err) {
            logger.error(
              `Error saving recording for session ${sessionId} during shutdown:`,
              err
            );
          }
        }
      )
    );
    audioRecorders.clear();

    // First close Socket.IO server which manages WebSocket connections
    await new Promise((resolve) => io.close(resolve));
    logger.log("Socket.IO server closed");

    // Then close all active sessions
    const activeSessions = bedrockClient.getActiveSessions();
    logger.log(`Closing ${activeSessions.length} active sessions...`);

    await Promise.all(
      activeSessions.map(async (sessionId) => {
        try {
          await bedrockClient.closeSession(sessionId);
          logger.log(`Closed session ${sessionId} during shutdown`);
        } catch (err) {
          logger.error(
            `Error closing session ${sessionId} during shutdown:`,
            err
          );
          bedrockClient.forceCloseSession(sessionId);
        }
      })
    );

    // Now close the HTTP server with a promise
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(forceExitTimer);
    logger.log("Server shut down");
    process.exit(0);
  } catch (err) {
    logger.error("Error during server shutdown:", err);
    process.exit(1);
  }
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
