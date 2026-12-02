import { createClient } from "@supabase/supabase-js";

/** Env vars required when Supabase Storage is enabled. */
export const S3_ENV_KEYS = [
  "SUPABASE_URL",
  "SUPABASE_KEY",
  "SUPABASE_BUCKET",
] as const;

let cached: { key: string; client: ReturnType<typeof createClient> } | null = null;

function client() {
  const url = process.env.SUPABASE_URL!;
  const key = process.env.SUPABASE_KEY!;
  const combo = `${url}\u0000${key}`;

  if (!cached || cached.key !== combo) {
    cached = {
      key: combo,
      client: createClient(url, key, {
        auth: { persistSession: false, autoRefreshToken: false },
      }),
    };
  }
  return cached.client;
}

function bucket(): string {
  return process.env.SUPABASE_BUCKET || "mock";
}

/**
 * Reads a JSON document object from Supabase Storage.
 *
 * @param objectKey - Storage path/key, e.g. `echo/registry.json`.
 * @returns The object body text, or `null` when missing.
 */
export async function s3Get(objectKey: string): Promise<string | null> {
  const { data, error } = await client().storage.from(bucket()).download(objectKey);
  if (error || !data) {
    return null;
  }
  return await data.text();
}

/**
 * Uploads/upserts a JSON document string to Supabase Storage.
 *
 * @param objectKey - Storage path/key, e.g. `echo/registry.json`.
 * @param body - The serialized JSON body.
 */
export async function s3Put(objectKey: string, body: string): Promise<void> {
  const file = new Blob([body], { type: "application/json" });
  const { error } = await client().storage
    .from(bucket())
    .upload(objectKey, file, { contentType: "application/json", upsert: true });

  if (error) {
    throw new Error(`Supabase storage upload failed for "${objectKey}": ${error.message}`);
  }
}

/**
 * Deletes an object from Supabase Storage. Deleting a missing key is not an error.
 *
 * @param objectKey - Storage path/key, e.g. `echo/payload.json`.
 */
export async function s3Delete(objectKey: string): Promise<void> {
  await client().storage.from(bucket()).remove([objectKey]);
}
