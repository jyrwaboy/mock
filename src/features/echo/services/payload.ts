import path from "node:path";

import type { PayloadRegistry } from "@/src/features/echo/types";
import {
  deleteJson,
  enqueueWrite,
  readJson,
  writeJson,
} from "@/src/shared/lib/storage/json-store";

/**
 * Route prefix stripped from captured payload keys so a request path and the
 * bare slug a client registered produce the same key.
 */
const ECHO_PREFIX = "/api/echo";

/** File name of the JSON document that persists captured payloads. */
const PAYLOAD_FILE = "payload.json";

/** Object key of the payload document inside the storage bucket. */
const PAYLOAD_OBJECT_KEY = "echo/payload.json";

/**
 * Normalizes a captured request path into a payload registry key.
 *
 * Mirrors `normalizeUrl()` in `./echo` so that this service and the mock
 * registry agree on the key for the same request:
 * `/api/echo/facial_registration` and `/facial_registration` both resolve to
 * `/facial_registration`. Strips the `/api/echo` route prefix, ensures a
 * leading `/`, and strips trailing slashes so `"/facial_registration"` and
 * `"/facial_registration/"` are one key. An empty or slash-only input
 * yields `/`.
 *
 * @param url - Raw request path or registered slug.
 * @returns The normalized payload key (e.g. `/facial_registration`).
 */
export function normalizePayloadKey(url: string): string {
  const trimmed = url.trim();
  const withoutPrefix = trimmed.startsWith(ECHO_PREFIX)
    ? trimmed.slice(ECHO_PREFIX.length)
    : trimmed;

  if (!withoutPrefix) {
    return "/";
  }
  const withSlash = withoutPrefix.startsWith("/")
    ? withoutPrefix
    : `/${withoutPrefix}`;

  return withSlash.replace(/\/+$/, "") || "/";
}

/**
 * Resolves the JSON file that persists captured payloads.
 *
 * Honors `PAYLOAD_DATA_DIR` first, then `ECHO_REGISTRY_FILE`, and otherwise
 * defaults to `data/echo/payload.json` under the current working directory.
 * Resolved lazily on each call — never cached at module scope — so callers
 * (e.g. tests or a fresh server session) can repoint it via the environment
 * after this module has already been imported.
 *
 * @returns The absolute path of the payload JSON file.
 */
export function payloadFilePath(): string {
  const dataDir = process.env.PAYLOAD_DATA_DIR;
  if (dataDir) {
    // The path is env-overridable, so Turbopack's trace analysis cannot
    // statically scope it; the default below is already scoped to the project
    // `data/` dir, so opt out of whole-project tracing here.
    return path.join(dataDir, PAYLOAD_FILE);
  }

  const registryDir = process.env.ECHO_REGISTRY_FILE;
  if (registryDir) {
    // The path is env-overridable, so Turbopack's trace analysis cannot
    // statically scope it; the default below is already scoped to the project
    // `data/` dir, so opt out of whole-project tracing here.
    return path.join(registryDir, PAYLOAD_FILE);
  }

  // Statically scoped under the project `data/` dir so Turbopack's trace
  // analysis does not pull the whole project into the server bundle.
  return path.join(process.cwd(), "data", "echo", PAYLOAD_FILE);
}

/**
 * Reads and parses the persisted payload document from S3 or the local file.
 *
 * A missing document yields an empty registry; unparseable JSON logs a warning
 * and also yields an empty registry. Configuration and I/O errors propagate.
 *
 * @param filePath - Local path of the payload JSON file.
 * @returns The parsed registry, or `{}` when absent or unparseable.
 */
async function loadFromFile(filePath: string): Promise<PayloadRegistry> {
  let parsed: unknown;
  try {
    parsed = await readJson<unknown>(filePath, PAYLOAD_OBJECT_KEY);
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.warn(`[echo] Ignoring corrupt payload file at ${filePath}`);
      return {};
    }
    throw error;
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as PayloadRegistry;
  }
  return {};
}

/**
 * Upserts a captured payload under its normalized key and persists the store.
 *
 * Reads the existing registry, merges this value in, and rewrites the document,
 * so a repeat request to the same path replaces its payload while every other
 * key is preserved. Storage is Supabase S3 in production when configured, and
 * the local `payload.json` file otherwise. An unparseable existing document is
 * warned about and treated as empty rather than raising.
 *
 * Concurrent calls are serialized within the process, so captures racing for
 * the store each observe their predecessors and none is silently dropped.
 *
 * @param url - Request path or slug to key the payload by. Defaults to `/`.
 * @param value - The captured payload, stored verbatim.
 */
export async function writePayload(
  value: unknown,
  url: string = "/",
): Promise<void> {
  const filePath = payloadFilePath();
  const key = normalizePayloadKey(url);

  return enqueueWrite(async () => {
    const registry = await loadFromFile(filePath);
    registry[key] = value;
    await writeJson(filePath, PAYLOAD_OBJECT_KEY, registry);
  });
}

/**
 * Returns every captured payload keyed by its normalized request path.
 *
 * Reads straight from disk on each call rather than serving an in-memory
 * cache, so a write, delete, or clear in the same process is immediately
 * visible. A missing or corrupt file yields `{}`. Never throws.
 *
 * @returns The full payload registry, or `{}` when absent or unparseable.
 */
export async function readPayloads(): Promise<PayloadRegistry> {
  return loadFromFile(payloadFilePath());
}

/**
 * Returns the payload captured for a single key, or `undefined` when absent.
 *
 * The stored value is returned verbatim, so a captured `null` comes back as
 * `null` and is distinguishable from an absent key, which yields `undefined`.
 * Callers can therefore test presence with `=== undefined`. Use
 * `readPayloads` to read the whole store in one call.
 *
 * @param key - Request path or slug to look up. Normalized before lookup.
 * @returns The stored payload, or `undefined` when the key is not present.
 */
export async function getPayload(key: string): Promise<unknown | undefined> {
  const registry = await readPayloads();

  return registry[normalizePayloadKey(key)];
}

/**
 * Removes a single captured payload and persists the result.
 *
 * A missing key is a no-op rather than an error: the store is left untouched
 * and `false` is returned without writing, which keeps repeated deletes safe.
 *
 * @param key - Request path or slug to remove. Normalized before deletion.
 * @returns `true` when the key existed and was removed, `false` otherwise.
 */
export async function deletePayload(key: string): Promise<boolean> {
  const filePath = payloadFilePath();
  const registry = await loadFromFile(filePath);
  const normalized = normalizePayloadKey(key);

  if (!Object.hasOwn(registry, normalized)) {
    return false;
  }

  delete registry[normalized];
  await writeJson(filePath, PAYLOAD_OBJECT_KEY, registry);

  return true;
}

/**
 * Clears every captured payload by removing the persisted document.
 *
 * Counts the keys *before* clearing so callers can report how many were
 * dropped. Clearing an already empty store is not an error: it returns `0` and
 * throws nothing, which makes the call idempotent and safe to repeat in
 * setup/teardown scripts. An absent or unremovable document is non-fatal.
 *
 * @returns The number of keys that existed immediately before the clear.
 */
export async function clearPayloads(): Promise<number> {
  const filePath = payloadFilePath();

  return enqueueWrite(async () => {
    const cleared = Object.keys(await loadFromFile(filePath)).length;
    try {
      await deleteJson(filePath, PAYLOAD_OBJECT_KEY);
    } catch {
      // Best effort — an absent or unremovable document is a non-fatal condition.
    }
    return cleared;
  });
}
