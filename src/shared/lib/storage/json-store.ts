import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { S3_ENV_KEYS, s3Delete, s3Get, s3Put } from "./s3-client";

/**
 * Reports whether storage should go to Supabase S3.
 *
 * S3 is production-only: any other `NODE_ENV` uses local disk even when the
 * vars are set. In production, all five vars → `true`, none → `false`, and a
 * partial set throws naming the missing vars so a typo cannot silently write
 * to an ephemeral disk.
 *
 * @throws {Error} When `NODE_ENV` is `production` and only some S3 vars are set.
 */
export function isS3StorageEnabled(): boolean {
  if (process.env.NODE_ENV !== "production") return false;

  const missing = S3_ENV_KEYS.filter((key) => !process.env[key]);
  if (missing.length === 0) return true;
  if (missing.length < S3_ENV_KEYS.length) {
    throw new Error(
      `Incomplete Supabase S3 configuration — missing ${missing.join(", ")}`,
    );
  }
  return false;
}

/**
 * Tail of the in-process write queue.
 *
 * Each store does read-modify-write; chaining the cycles makes each one observe
 * its predecessor's result instead of clobbering it.
 *
 * shortcut: the queue is per process — two Render/Vercel instances can still
 * last-writer-win. Upgrade to ETag/If-Match conditional writes if multi-instance
 * correctness is ever required.
 */
let writeChain: Promise<void> = Promise.resolve();

/**
 * Runs `task` after every queued write and queues it for the ones that follow.
 *
 * A rejected task must not stall the queue, so the chain is advanced past the
 * failure while the caller still receives the original result.
 */
export function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const result = writeChain.then(task);
  writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** Reports whether a local read failed because the file is absent. */
function isMissingFile(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

/**
 * Reads and parses a JSON document from S3 or the local file.
 *
 * @param filePath - Local path used when the S3 backend is off.
 * @param objectKey - Bucket key used when the S3 backend is on.
 * @returns The parsed document, or `null` when the object/file is missing.
 * @throws {SyntaxError} When the stored JSON cannot be parsed.
 */
export async function readJson<T>(
  filePath: string,
  objectKey: string,
): Promise<T | null> {
  let raw: string | null;

  if (isS3StorageEnabled()) {
    raw = await s3Get(objectKey);
  } else {
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  if (raw === null) return null;
  return JSON.parse(raw) as T;
}

/**
 * Serializes and writes a JSON document to S3 or the local file.
 *
 * Local writes go to a uniquely named temp file and are renamed into place, so
 * a crash cannot leave a truncated store. S3 PUTs are atomic already.
 *
 * @param filePath - Local path used when the S3 backend is off.
 * @param objectKey - Bucket key used when the S3 backend is on.
 * @param data - The JSON-serializable value to persist.
 */
export async function writeJson(
  filePath: string,
  objectKey: string,
  data: unknown,
): Promise<void> {
  const body = JSON.stringify(data, null, 2);

  if (isS3StorageEnabled()) {
    await s3Put(objectKey, body);
    return;
  }

  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, body, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Deletes the document from S3 or the local file. A missing document is not an
 * error.
 *
 * @param filePath - Local path used when the S3 backend is off.
 * @param objectKey - Bucket key used when the S3 backend is on.
 */
export async function deleteJson(
  filePath: string,
  objectKey: string,
): Promise<void> {
  if (isS3StorageEnabled()) {
    await s3Delete(objectKey);
    return;
  }
  await rm(filePath, { force: true });
}
