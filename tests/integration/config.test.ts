/**
 * Owner console → Keys & integrations: keys saved in the app are encrypted at rest, never returned,
 * take effect without a restart, are validated before saving, and can be cleared. Plus owner roles.
 */
import { afterEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { schema, serviceDb } from "@/lib/db/client";
import { env, integrationStatus } from "@/lib/env";
import { getConfigOverrides } from "@/lib/config-overrides";
import { getConfigView, loadConfigOverrides, saveConfig } from "@/lib/services/config";
import { isOwnerEmail, listAudit, setRole } from "@/lib/services/admin";
import { BOOTSTRAP_OWNER_SHA256 } from "@/lib/owners";
import { createUser } from "../helpers";

async function makeOwner() {
  const u = await createUser();
  await serviceDb().update(schema.profiles).set({ role: "owner" }).where(eq(schema.profiles.id, u.id));
  return u;
}

afterEach(async () => {
  await serviceDb().delete(schema.appSettings).where(eq(schema.appSettings.key, "integration_config"));
  await loadConfigOverrides(true);
});

describe("keys & integrations saved in the app", () => {
  it("stores secrets encrypted, never returns them, and applies them immediately", async () => {
    const owner = await makeOwner();
    expect(env().YOUTUBE_API_KEY).not.toBe("AIzaSy-test-key-1234");
    const view = await saveConfig(owner.id, { YOUTUBE_API_KEY: "AIzaSy-test-key-1234", GOOGLE_CLIENT_ID: "client-id.apps.googleusercontent.com" });

    const yt = view.find((f) => f.key === "YOUTUBE_API_KEY")!;
    expect(yt).toMatchObject({ set: true, source: "app", value: null, hint: "ends 1234" });
    expect(JSON.stringify(view)).not.toContain("AIzaSy-test-key-1234");
    expect(view.find((f) => f.key === "GOOGLE_CLIENT_ID")).toMatchObject({ value: "client-id.apps.googleusercontent.com", source: "app" });

    const [row] = await serviceDb().select().from(schema.appSettings).where(eq(schema.appSettings.key, "integration_config"));
    expect(JSON.stringify(row.value)).not.toContain("AIzaSy-test-key-1234"); // encrypted at rest
    expect(JSON.stringify(row.value)).toContain("client-id.apps.googleusercontent.com"); // non-secret kept readable

    expect(env().YOUTUBE_API_KEY).toBe("AIzaSy-test-key-1234");
    expect(integrationStatus().youtube_public).toBe(true);

    const log = await listAudit(5);
    const entry = log.find((l) => l.action === "config_changed")!;
    expect(entry.detail).toMatchObject({ keys: ["YOUTUBE_API_KEY", "GOOGLE_CLIENT_ID"] });
    expect(JSON.stringify(entry)).not.toContain("AIzaSy");
  });

  it("clearing a value falls back to the server's setting", async () => {
    const owner = await makeOwner();
    const before = env().OPENAI_MODEL;
    await saveConfig(owner.id, { OPENAI_MODEL: "gpt-test-model" });
    expect(env().OPENAI_MODEL).toBe("gpt-test-model");
    await saveConfig(owner.id, { OPENAI_MODEL: null });
    expect(env().OPENAI_MODEL).toBe(before);
    expect(getConfigOverrides().OPENAI_MODEL).toBeUndefined();
  });

  it("refuses unknown keys, protected settings and invalid choices", async () => {
    const owner = await makeOwner();
    await expect(saveConfig(owner.id, { DATABASE_URL: "postgres://evil" })).rejects.toMatchObject({ status: 400 });
    await expect(saveConfig(owner.id, { TOKEN_ENCRYPTION_KEY: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(saveConfig(owner.id, { AI_PROVIDER: "skynet" })).rejects.toMatchObject({ status: 400 });
    expect(Object.keys(getConfigOverrides())).toHaveLength(0);
  });

  it("other server instances pick up a change on their next refresh", async () => {
    const owner = await makeOwner();
    await saveConfig(owner.id, { TIKTOK_CLIENT_KEY: "tt-key" });
    const { setConfigOverrides } = await import("@/lib/config-overrides");
    setConfigOverrides({}); // simulate a fresh instance
    await loadConfigOverrides(true);
    expect(getConfigOverrides().TIKTOK_CLIENT_KEY).toBe("tt-key");
  });

  it("lists every editable setting with where its value comes from", async () => {
    const view = await getConfigView();
    expect(view.map((f) => f.key)).toEqual(expect.arrayContaining(["AI_PROVIDER", "YOUTUBE_API_KEY", "REDIS_URL", "GOOGLE_CLIENT_SECRET", "INSTAGRAM_APP_SECRET"]));
    expect(view.every((f) => !f.secret || f.value === null)).toBe(true);
  });
});

describe("owner roles", () => {
  it("an owner can make another account owner and remove it again, but not change their own", async () => {
    const owner = await makeOwner();
    const other = await createUser();
    expect((await setRole(owner.id, other.id, "owner")).role).toBe("owner");
    expect((await setRole(owner.id, other.id, "user")).role).toBe("user");
    await expect(setRole(owner.id, owner.id, "user")).rejects.toMatchObject({ status: 400 });
    const log = await listAudit(5);
    expect(log.some((l) => l.action === "owner_removed")).toBe(true);
  });

  it("disabled accounts must be re-enabled before becoming owner", async () => {
    const owner = await makeOwner();
    const other = await createUser();
    await serviceDb().update(schema.profiles).set({ disabledAt: new Date() }).where(eq(schema.profiles.id, other.id));
    await expect(setRole(owner.id, other.id, "owner")).rejects.toMatchObject({ status: 409 });
  });

  it("the creator's account is recognised by its hashed email only", () => {
    expect(BOOTSTRAP_OWNER_SHA256).toHaveLength(1);
    expect(isOwnerEmail("YouYouJosef18@Gmail.com ")).toBe(true);
    expect(isOwnerEmail("someone@gmail.com")).toBe(false);
  });
});
