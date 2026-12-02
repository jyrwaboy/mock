import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

/** Env vars that must all be present before any S3 call is made. */
export const S3_ENV_KEYS = [
  "SUPABASE_S3_ENDPOINT",
  "SUPABASE_S3_REGION",
  "SUPABASE_S3_ACCESS_KEY",
  "SUPABASE_S3_SECRET_KEY",
  "SUPABASE_S3_BUCKET",
] as const;

let cached: { key: string; client: S3Client } | null = null;

/**
 * Returns an S3 client for the current env, rebuilding it when the env changes.
 * The caller must have validated the env via `isS3StorageEnabled()` first, since
 * the env values are non-null asserted here.
 */
function client(): S3Client {
  const endpoint = process.env.SUPABASE_S3_ENDPOINT!;
  const region = process.env.SUPABASE_S3_REGION!;
  const accessKeyId = process.env.SUPABASE_S3_ACCESS_KEY!;
  const secretAccessKey = process.env.SUPABASE_S3_SECRET_KEY!;
  const key = [endpoint, region, accessKeyId, secretAccessKey].join("\u0000");

  if (cached?.key !== key) {
    cached = {
      key,
      client: new S3Client({
        endpoint,
        region,
        forcePathStyle: true,
        credentials: { accessKeyId, secretAccessKey },
        // Supabase S3 gateway requires unsigned payload or V4 compatibility,
        // and rejects extra signing headers calculated by AWS SDK v3.
        sha256: undefined,
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
        requestHandler: { requestTimeout: 10_000, connectionTimeout: 2_000 },
      }),
    };
  }
  return cached.client;
}

/** Returns the configured bucket name. */
function bucket(): string {
  return process.env.SUPABASE_S3_BUCKET!;
}

/**
 * Reads an object from the bucket.
 *
 * @param key - Object key, e.g. `echo/registry.json`.
 * @returns The object body, or `null` when the key does not exist.
 */
export async function s3Get(key: string): Promise<string | null> {
  try {
    const response = await client().send(
      new GetObjectCommand({ Bucket: bucket(), Key: key }),
    );
    return (await response.Body?.transformToString()) ?? null;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })
      .$metadata?.httpStatusCode;
    if (
      error instanceof Error &&
      (error.name === "NoSuchKey" ||
        error.name === "NotFound" ||
        status === 404)
    ) {
      return null;
    }
    throw error;
  }
}

/**
 * Writes a UTF-8 JSON object to the bucket. S3 PUTs replace the whole object
 * atomically, so no temp file is needed.
 *
 * @param key - Object key, e.g. `logs.json`.
 * @param body - The serialized JSON body.
 */
export async function s3Put(key: string, body: string): Promise<void> {
  await client().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: "application/json",
    }),
  );
}

/**
 * Deletes an object from the bucket. Deleting a missing key is not an error.
 *
 * @param key - Object key, e.g. `echo/payload.json`.
 */
export async function s3Delete(key: string): Promise<void> {
  await client().send(
    new DeleteObjectCommand({ Bucket: bucket(), Key: key }),
  );
}
