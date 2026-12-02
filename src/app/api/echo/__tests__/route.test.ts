import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DELETE, GET, POST } from "../route";

let dataDir: string;
let tempDirs: string[];

beforeEach(() => {
  tempDirs = [];
  delete process.env.ECHO_REGISTRY_FILE;
  dataDir = mkdtempSync(path.join(tmpdir(), "echo-route-"));
  tempDirs.push(dataDir);
  process.env.ECHO_REGISTRY_FILE = dataDir;
});

afterEach(() => {
  delete process.env.ECHO_REGISTRY_FILE;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** Builds a web `Request` that the route handlers accept as a `NextRequest`. */
function postRequest(body: unknown): NextRequest {
  return new Request("http://localhost:3000/api/echo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }) as unknown as NextRequest;
}

async function callPost(body: unknown): Promise<Response> {
  return POST(postRequest(body), {} as never) as Promise<Response>;
}

/** The registry handlers ignore their arguments, so call them bare. */
const callGet = GET as () => Promise<Response>;
const callDelete = DELETE as () => Promise<Response>;

/** Seeds the persisted registry directly, bypassing the endpoint under test. */
function seedRegistry(registry: Record<string, unknown>): void {
  writeFileSync(
    path.join(dataDir, "registry.json"),
    JSON.stringify(registry, null, 2),
    "utf8",
  );
}

describe("POST /api/echo (seed a mock)", () => {
  it("echoes the submitted data at 200 by default", async () => {
    const response = await callPost({ data: { ok: true } });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("echoes at the submitted status_code", async () => {
    const response = await callPost({ data: { ok: true }, status_code: 201 });

    expect(response.status).toBe(201);
  });

  it("registers the entry under its normalized url", async () => {
    await callPost({ url: "/seed/", data: { ok: true }, status_code: 201 });

    const body = await (await callGet()).json();

    expect(body).toEqual({ "/seed": { data: { ok: true }, status_code: 201 } });
  });

  it("registers the fallback entry when url is omitted", async () => {
    await callPost({ data: { fallback: true } });

    const body = await (await callGet()).json();

    expect(body).toEqual({ "*": { data: { fallback: true } } });
  });

  it("rejects a body without data as 400", async () => {
    const response = await callPost({ url: "/seed" });

    expect(response.status).toBe(400);
  });
});

describe("GET /api/echo", () => {
  it("returns an empty registry when nothing was seeded", async () => {
    const response = await callGet();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  });
});

describe("DELETE /api/echo (clear registry)", () => {
  it("reports how many mocks were removed and empties the registry", async () => {
    seedRegistry({
      "/seed": { data: { ok: true } },
      "/other": { data: { ok: false } },
    });

    const response = await callDelete();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cleared: 2 });
    expect(await (await callGet()).json()).toEqual({});
  });

  it("returns 200 with cleared 0 when nothing was seeded", async () => {
    const response = await callDelete();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cleared: 0 });
  });
});
