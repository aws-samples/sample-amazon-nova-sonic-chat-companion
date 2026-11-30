import { randomUUID } from "node:crypto";

/**
 * A random UUID that never comes from Node's entropy cache.
 * On AgentCore Runtime V2 every session restores the same memory snapshot,
 * so a cache filled before the snapshot would hand out the same IDs in
 * every session. With the snapshot-safe OpenSSL, fresh reads are unique.
 */
export const newId = (): string => randomUUID({ disableEntropyCache: true });
