import { afterEach, describe, expect, it } from "vitest";
import { http, setFetchForTests } from "@/lib/providers/http";

describe("network errors", () => {
  afterEach(() => setFetchForTests(null));
  it("say plainly when a service's certificate is broken", async () => {
    setFetchForTests(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } });
    });
    const err = await http("https://api.example.test/v1/post").catch((e) => e);
    expect(err.message).toContain("broken security certificate (CERT_HAS_EXPIRED)");
    expect(err.opts).toMatchObject({ retryable: true, code: "tls_certificate_invalid" });
  });
  it("keep the low-level code for other network failures", async () => {
    setFetchForTests(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } });
    });
    const err = await http("https://api.example.test/").catch((e) => e);
    expect(err.message).toBe("Network error calling api.example.test: fetch failed (ENOTFOUND)");
  });
});
