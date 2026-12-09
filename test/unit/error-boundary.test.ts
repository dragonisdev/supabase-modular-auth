import type { Request, Response } from "express";

import { adminRoleSchema } from "@supabase-modular-auth/types";
import express from "express";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { errorHandler } from "../../backend/src/middleware/error.middleware.ts";
import {
  logError,
  logRegistrationError,
  logSecurityEvent,
} from "../../backend/src/utils/logger.ts";

const secret = "FICTIONAL-DO-NOT-LOG-9x!";
const request = {
  id: "safe-request-id",
  ip: "192.0.2.1",
  method: "POST",
  originalUrl: `/auth/reset-password?token=${secret}`,
  route: { path: "/auth/reset-password" },
  headers: { cookie: `session=${secret}` },
  get: () => secret,
} as unknown as Request;
function render(error: unknown) {
  let status = 200;
  let body: unknown;
  const res = {
    status: vi.fn((value: number) => {
      status = value;
      return res;
    }),
    json: (value: unknown) => {
      body = value;
    },
  };
  errorHandler(error, request, res as unknown as Response, vi.fn());
  return { status, body };
}
function parserError(body: string, limit = "1kb"): Promise<unknown> {
  const req = new IncomingMessage(new Socket());
  req.method = "POST";
  req.headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
  };
  const res = new ServerResponse(req);
  const result = new Promise((resolve) =>
    express.json({ limit })(req as Request, res as Response, (error?: unknown) => resolve(error)),
  );
  req.push(body);
  req.push(null);
  return result;
}
describe("safe error boundary (SCH-10, SCH-15)", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  it.each(["production", "development"])(
    "omits messages, stacks, nested causes, query tokens, headers and unknown context in %s",
    (environment) => {
      vi.stubEnv("NODE_ENV", environment);
      try {
        const error = new Error(secret, { cause: new Error(`postgres://user:${secret}@db/app`) });
        error.stack = secret;
        logError(error, request, {
          operation: "login",
          password: secret,
          nested: { session: secret },
          note: secret,
        });
        logRegistrationError("user@example.com", error, request);
        logSecurityEvent("TEST", request, { note: secret, nested: { connectionString: secret } });
        expect(
          JSON.stringify([
            ...vi.mocked(console.error).mock.calls,
            ...vi.mocked(console.log).mock.calls,
          ]),
        ).not.toContain(secret);
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining("safe-request-id"));
        expect(JSON.parse(vi.mocked(console.error).mock.calls[0][0] as string)).toMatchObject({
          context: { operation: "login" },
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
  it("normalizes real malformed JSON without retaining password fragments", async () => {
    const error = await parserError(`{"password":${secret}}`);
    expect(error).toBeInstanceOf(Error);
    expect(render(error)).toMatchObject({
      status: 400,
      body: { success: false, error: "INVALID_INPUT" },
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
  });
  it("returns HTTP 413 for a real oversized JSON body", async () => {
    const error = await parserError(JSON.stringify({ password: secret.repeat(100) }));
    expect(render(error)).toMatchObject({
      status: 413,
      body: { success: false, error: "INVALID_INPUT" },
    });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
  });
  it("normalizes raw Zod errors without exposing submitted values or custom issue text", () => {
    const parsed = adminRoleSchema.refine(() => false, { message: secret }).safeParse("admin");
    if (parsed.success) {
      throw new Error("Expected invalid input");
    }
    const result = render(parsed.error);
    expect(result.status).toBe(400);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(secret);
  });
  it("keeps unexpected errors generic", () => {
    expect(render(new Error(secret))).toMatchObject({
      status: 500,
      body: { error: "INTERNAL_ERROR", message: "An unexpected error occurred" },
    });
  });
});
