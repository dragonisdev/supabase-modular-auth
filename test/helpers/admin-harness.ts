import type { Request, Response, NextFunction } from "express";

import { vi } from "vitest";

import type { AdminAuditLog } from "../../types/src/admin.ts";

import { errorHandler } from "../../backend/src/middleware/error.middleware.ts";

export const actorId = "11111111-1111-4111-8111-111111111111";
export const targetId = "22222222-2222-4222-8222-222222222222";
export const user = {
  id: targetId,
  email: "target@example.com",
  app_metadata: { role: "user", is_admin: false },
};

export async function invoke<T = unknown>(
  method: (req: Request, res: Response, next: NextFunction) => Promise<void>,
  overrides: Record<string, unknown> = {},
) {
  const req = {
    body: {},
    query: {},
    params: { id: targetId },
    user: { id: actorId, email: "admin@example.com" },
    id: "request-id",
    ip: "192.0.2.1",
    method: "POST",
    get: () => undefined,
    ...overrides,
  } as unknown as Request;
  const response = {
    statusCode: 200,
    status: vi.fn((status: number) => {
      response.statusCode = status;
      return response;
    }),
    json: vi.fn((body: unknown) => body),
  };
  const next = vi.fn();
  await method(req, response as unknown as Response, next);
  if (next.mock.calls.length) {
    errorHandler(next.mock.calls[0][0], req, response as unknown as Response, vi.fn());
  }
  return {
    status: response.statusCode,
    body: response.json.mock.calls.at(-1)?.[0] as {
      success: boolean;
      data: T;
      error?: string;
      message: string;
    },
  };
}

export function auditStore() {
  const rows = new Map<string, AdminAuditLog>();
  const insert = vi.fn(async (row: AdminAuditLog): Promise<{ error: unknown }> => {
    if (rows.has(row.id)) {
      return { error: { code: "23505" } };
    }
    rows.set(row.id, structuredClone(row));
    return { error: null };
  });
  const read = vi.fn(async (id?: string) => ({
    data: id ? (rows.get(id) ?? null) : [...rows.values()],
    error: null as unknown,
    count: rows.size,
  }));
  const client = {
    from: vi.fn(() => ({
      insert: (row: AdminAuditLog) => ({ abortSignal: () => insert(row) }),
      select: () => {
        let id: string | undefined;
        const builder = {
          eq: (field: string, value: string) => {
            if (field === "id") {
              id = value;
            }
            return builder;
          },
          order: () => builder,
          range: () => builder,
          maybeSingle: () => builder,
          abortSignal: () => builder,
          then: (
            resolve: (value: Awaited<ReturnType<typeof read>>) => unknown,
            reject?: (reason: unknown) => unknown,
          ) => read(id).then(resolve, reject),
        };
        return builder;
      },
    })),
    rpc: vi.fn(() => ({ abortSignal: async () => ({ error: null }) })),
  };
  return { rows, insert, read, client };
}
