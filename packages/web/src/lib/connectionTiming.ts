import type { Socket } from "socket.io-client";

/** How long a connection took, measured from when the client started it. */
export interface ConnectionTiming {
  /** "new": a new runtime session; "reconnect": the same session after a drop. */
  connection: "new" | "reconnect";
  /** Until the WebSocket upgrade completed (HTTP 101). */
  webSocketOpenMs?: number;
  /** Until Engine.IO's open packet arrived. */
  handshakeMs?: number;
  /** Until the Socket.IO connection was usable. */
  connectMs: number;
}

const round = (v: number | undefined) => (v === undefined ? undefined : Math.round(v));

/**
 * Reports a ConnectionTiming for every successful connect of `socket`.
 * Call it right after io(), so the first transport can be observed.
 */
export function trackConnectionTiming(
  socket: Socket,
  onMeasured: (timing: ConnectionTiming) => void,
  now: () => number = () => performance.now()
): void {
  let start = now();
  let connection: ConnectionTiming["connection"] = "new";
  let marks: { ws?: number; handshake?: number } = {};

  const watchTransport = () => {
    // The manager creates the engine and its WebSocket transport synchronously in open().
    const transport = (socket.io as any).engine?.transport;
    transport?.once?.("open", () => {
      marks.ws ??= now() - start;
    });
  };
  const restart = () => {
    start = now();
    connection = "reconnect";
    marks = {};
    queueMicrotask(watchTransport);
  };

  watchTransport();
  socket.io.on("reconnect_attempt", restart);
  socket.on("disconnect", restart);
  socket.io.on("open", () => {
    marks.handshake ??= now() - start;
  });
  socket.on("connect", () => {
    onMeasured({
      connection,
      webSocketOpenMs: round(marks.ws),
      handshakeMs: round(marks.handshake),
      connectMs: Math.round(now() - start),
    });
  });
}
