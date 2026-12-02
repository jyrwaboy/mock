import path from "node:path";

import { MAX_LOGS_BYTES, type LogEntry } from "@/src/features/logs/types";
import {
  deleteJson,
  readJson,
  writeJson,
} from "@/src/shared/lib/storage/json-store";

/** File name of the JSON array that persists captured logs. */
const LOGS_FILE = "logs.json";

/** Returns the UTF-8 byte length of a string. */
function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

/**
 * Resolves the JSON file that persists captured logs.
 *
 * Honors `LOGS_DATA_DIR` when set; otherwise defaults to `data/logs/logs.json`
 * under the current working directory. Resolved lazily on each call — never
 * cached at module scope — so tests or a fresh server session can repoint it via
 * the environment after this module has been imported.
 *
 * @returns The absolute path of the logs JSON file.
 */
export function logsFilePath(): string {
  const dataDir = process.env.LOGS_DATA_DIR;
  if (dataDir) {
    // Env-overridable, so opt out of Turbopack's whole-project trace analysis.
    return path.join(/*turbopackIgnore: true*/ dataDir, LOGS_FILE);
  }
  return path.join(process.cwd(), "data", "logs", LOGS_FILE);
}

/**
 * Reads and parses the persisted logs document from S3 or the local file.
 *
 * A missing document or well-formed JSON that is not an array yields an empty
 * array. Unparseable JSON logs a warning and also yields an empty array.
 * Configuration and I/O errors propagate.
 *
 * @param filePath - Local path of the logs JSON file.
 * @returns The stored entries in order, or `[]` when absent/corrupt.
 */
async function loadFromFile(filePath: string): Promise<LogEntry[]> {
  let parsed: unknown;
  try {
    parsed = await readJson<unknown>(filePath, LOGS_FILE);
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.warn(`[logs] Ignoring corrupt logs file at ${filePath}`);
      return [];
    }
    throw error;
  }
  return Array.isArray(parsed) ? (parsed as LogEntry[]) : [];
}

/**
 * Evicts the oldest entries until the persisted array fits within
 * {@link MAX_LOGS_BYTES}.
 *
 * Measures the *pretty-printed* form — the exact bytes {@link persist} writes —
 * so the cap bounds the real file size, not a smaller compact estimate. Returns
 * the surviving suffix and how many leading entries were dropped.
 */
function trimToCap(entries: LogEntry[]): {
  entries: LogEntry[];
  dropped: number;
} {
  let start = 0;
  while (
    start < entries.length &&
    byteLength(JSON.stringify(entries.slice(start), null, 2)) > MAX_LOGS_BYTES
  ) {
    start += 1;
  }
  return { entries: entries.slice(start), dropped: start };
}

/**
 * Tail of the in-process write queue. `appendLogEntries` is a read-modify-write
 * cycle; chaining the cycles makes each one observe its predecessor's result so
 * concurrent appends are not silently lost. Scoped to the single Node process.
 */
let writeChain: Promise<void> = Promise.resolve();

/**
 * Runs `task` after every queued write and queues it for the ones that follow.
 *
 * A rejected task must not stall the queue, so the chain is advanced past the
 * failure while the caller still receives the original result.
 */
function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const result = writeChain.then(task);
  writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Appends entries to the store and persists the result.
 *
 * Loads the current array, concatenates the new entries on the end, evicts the
 * oldest entries until the serialized store fits within {@link MAX_LOGS_BYTES},
 * and rewrites the document. Persistent storage is Supabase S3 in production
 * when configured, and the local `logs.json` file otherwise. Concurrent calls
 * are serialized in-process.
 *
 * @param entries - Fully-formed entries (timestamps already stamped).
 * @returns `{ stored, dropped }` — the number appended and evicted respectively.
 */
export async function appendLogEntries(
  entries: LogEntry[],
): Promise<{ stored: number; dropped: number }> {
  const filePath = logsFilePath();

  return enqueueWrite(async () => {
    const existing = await loadFromFile(filePath);
    const { entries: trimmed, dropped } = trimToCap([...existing, ...entries]);
    await writeJson(filePath, LOGS_FILE, trimmed);
    return { stored: entries.length, dropped };
  });
}

/**
 * Returns every stored log entry in insertion order, read straight from storage
 * so writes/clears in the same process are immediately visible.
 *
 * @returns The stored entries, or `[]` when absent/corrupt.
 */
export async function readLogEntries(): Promise<LogEntry[]> {
  return loadFromFile(logsFilePath());
}

/**
 * Removes the persisted logs document and reports how many entries it held.
 *
 * Counts before deleting so callers can report the number dropped. Clearing an
 * already empty store returns `0` and throws nothing (idempotent).
 *
 * @returns The number of entries that existed immediately before the clear.
 */
export async function clearLogStore(): Promise<number> {
  const filePath = logsFilePath();
  const cleared = (await loadFromFile(filePath)).length;
  try {
    await deleteJson(filePath, LOGS_FILE);
  } catch {
    // Best effort — an absent or unremovable document is non-fatal.
  }
  return cleared;
}
