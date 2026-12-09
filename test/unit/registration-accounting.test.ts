import type { SupabaseClient } from "@supabase/supabase-js";

import { beforeEach, expect, it, vi } from "vitest";

import config from "../../backend/src/config/env.ts";
import { AuthController } from "../../backend/src/controllers/auth.controller.ts";
import SupabaseService from "../../backend/src/services/supabase.service.ts";
import { invoke, user } from "../helpers/admin-harness.ts";

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});
it("gives identical full registration sequences for existing and initially unused emails across IP changes (SCH-13)", async () => {
  const controller = new AuthController();
  const existing = new Set(["existing-sequence@example.com"]);
  const signUp = vi.fn(async ({ email }: { email: string }) => {
    if (existing.has(email)) {
      return {
        data: { user: null },
        error: { code: "user_already_exists", message: "Already registered" },
      };
    }
    existing.add(email);
    return { data: { user }, error: null };
  });
  vi.spyOn(SupabaseService, "createSessionClient").mockReturnValue({
    auth: { signUp },
  } as unknown as SupabaseClient);
  const sequence = async (email: string, subnet: number) => {
    const results = [];
    for (let attempt = 0; attempt < config.LOCKOUT_MAX_ATTEMPTS + 2; attempt++) {
      results.push(
        // oxlint-disable-next-line no-await-in-loop -- Compare sequential, externally visible throttling histories.
        await invoke(controller.register.bind(controller), {
          ip: `198.51.${subnet}.${attempt + 1}`,
          body: {
            email: attempt % 2 ? email.toUpperCase() : email,
            password: "correct horse battery staple",
            username: "User",
          },
        }),
      );
    }
    return results;
  };
  const known = await sequence("existing-sequence@example.com", 100);
  const unused = await sequence("unused-sequence@example.com", 101);
  expect(unused).toEqual(known);
  expect(known.map((result) => result.status)).toEqual([
    ...Array.from({ length: config.LOCKOUT_MAX_ATTEMPTS }, () => 201),
    429,
    429,
  ]);
  expect(signUp).toHaveBeenCalledTimes(config.LOCKOUT_MAX_ATTEMPTS * 2);
});
it("uses HTTP 429 for the provider's registration send limit", async () => {
  const signUp = vi.fn().mockResolvedValue({
    data: { user: null },
    error: { code: "over_email_send_rate_limit", message: "limited" },
  });
  vi.spyOn(SupabaseService, "createSessionClient").mockReturnValue({
    auth: { signUp },
  } as unknown as SupabaseClient);
  const controller = new AuthController();
  expect(
    await invoke(controller.register.bind(controller), {
      ip: "203.0.113.8",
      body: {
        email: "limited@example.com",
        password: "correct horse battery staple",
        username: "User",
      },
    }),
  ).toMatchObject({ status: 429, body: { error: "RATE_LIMITED" } });
});
