import path from "node:path";

import type { EchoEntry, EchoRegistry } from "@/src/features/echo/types";
import {
  deleteJson,
  enqueueWrite,
  readJson,
  writeJson,
} from "@/src/shared/lib/storage/json-store";

/**
 * Reserved registry key for the fallback entry registered without a `url`.
 *
 * Since every URL-derived key is normalized to start with `/`, the `"*"`
 * wildcard can never collide with a real path.
 */
export const DEFAULT_ENTRY_KEY = "*";

/** File name of the local registry document. */
const REGISTRY_FILE = "registry.json";

/** Object key of the registry document inside the storage bucket. */
const REGISTRY_OBJECT_KEY = "echo/registry.json";

/**
 * Resolves the local JSON file that persists the registry.
 *
 * Honors `ECHO_REGISTRY_FILE` when set; otherwise defaults to
 * `data/echo/registry.json` under the current working directory. Resolved
 * lazily on each call so tests can repoint it via the environment.
 */
function registryFilePath(): string {
  const override = process.env.ECHO_REGISTRY_FILE;

  if (override) {
    return path.join(override, REGISTRY_FILE);
  }
  return path.join(process.cwd(), "data", "echo", REGISTRY_FILE);
}

/**
 * Reads and parses the registry from S3 or the local file.
 *
 * A missing store yields `{}`; unparseable JSON logs a warning and also yields
 * `{}`. Configuration and I/O errors propagate.
 *
 * @returns The parsed registry, or `{}` when absent or unparseable.
 */
async function loadRegistry(): Promise<EchoRegistry> {
  const filePath = registryFilePath();
  let parsed: unknown;

  try {
    parsed = await readJson<unknown>(filePath, REGISTRY_OBJECT_KEY);
  } catch (error) {
    if (error instanceof SyntaxError) {
      console.warn(`[echo] Ignoring corrupt registry file at ${filePath}`);
      return {};
    }
    throw error;
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as EchoRegistry;
  }
  return {};
}

/**
 * Returns the entry registered for a URL, or `undefined` when none exists.
 *
 * Reads through to storage on every call, so entries written by another
 * instance are visible.
 *
 * @param url - Normalized registry key (e.g. `/articles/1`).
 * @returns The stored entry, or `undefined` when none is registered.
 */
export async function getEntry(url: string): Promise<EchoEntry | undefined> {
  return (await loadRegistry())[url];
}

/**
 * Registers (or replaces) the entry for a URL and persists the whole registry.
 *
 * Last write per URL wins. Concurrent calls in this process are serialized, so
 * each read-modify-write cycle observes its predecessor's result.
 *
 * @param url - Normalized registry key (e.g. `/articles/1`).
 * @param entry - The mock data and optional status code to store.
 */
export async function setEntry(url: string, entry: EchoEntry): Promise<void> {
  const filePath = registryFilePath();

  await enqueueWrite(async () => {
    const registry = await loadRegistry();
    registry[url] = entry;
    await writeJson(filePath, REGISTRY_OBJECT_KEY, registry);
  });
}

/**
 * Returns all registered entries keyed by their normalized URL.
 *
 * @returns A fresh registry record read from persistent storage.
 */
export async function getAllEntries(): Promise<EchoRegistry> {
  return loadRegistry();
}

/**
 * Clears the registry by deleting the persisted document. Deleting an already
 * absent document is not an error.
 */
export async function resetStore(): Promise<void> {
  // Queued so a concurrent `setEntry` cannot land after the delete and
  // resurrect entries the clear already reported as removed.
  await enqueueWrite(async () => {
    await deleteJson(registryFilePath(), REGISTRY_OBJECT_KEY);
  });
}
