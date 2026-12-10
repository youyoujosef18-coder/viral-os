/**
 * The workspace owner has no per-user request limits; everyone else keeps them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const current = vi.hoisted(() => ({ user: { id: "", email: "", role: "user" as string | undefined } }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), connection: async () => {} }));
vi.mock("@/lib/auth/session", async (orig) => ({ ...(await orig<typeof import("@/lib/auth/session")>()), requireUser: async () => current.user }));

const { route } = await import("@/lib/api/handler");
const { createUser } = await import("../helpers");

const limited = route(async () => ({ ok: true }), { rateLimit: { bucket: `owner-limit-test-${Date.now()}`, limit: 2, windowSeconds: 600 } });
const hit = async () => (await limited(new NextRequest("http://localhost/api/test"), { params: Promise.resolve({}) } as never)).status;

describe("per-user request limits", () => {
  beforeEach(async () => {
    const u = await createUser();
    current.user = { id: u.id, email: u.email, role: "user" };
  });

  it("a normal user is limited", async () => {
    expect([await hit(), await hit(), await hit()]).toEqual([200, 200, 429]);
  });

  it("the owner is not limited", async () => {
    current.user.role = "owner";
    const codes = [];
    for (let i = 0; i < 6; i++) codes.push(await hit());
    expect(codes).toEqual([200, 200, 200, 200, 200, 200]);
  });
});
