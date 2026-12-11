import { expect, test } from "vitest";
import { tidyProviderError } from "@/lib/providers/ai";
test("provider errors read as one status and the provider message", () => {
  expect(tidyProviderError('400 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low."},"request_id":"x"}')).toBe("400 Your credit balance is too low.");
  expect(tidyProviderError("401 401 Incorrect API key provided: k.")).toBe("401 Incorrect API key provided: k.");
  expect(tidyProviderError("403 To use {weird")).toBe("403 To use {weird");
});
