import { beforeAll, describe, expect, it } from "vitest";
import { autoPostToken, verifyAutoPostToken } from "./autoPostToken";

describe("autoPostToken", () => {
  beforeAll(() => {
    process.env.AUTH_SECRET = "test-secret";
  });

  it("round-trips to the user id, with or without the Bearer prefix", () => {
    const token = autoPostToken(42);
    expect(verifyAutoPostToken(token)).toBe(42);
    expect(verifyAutoPostToken(`Bearer ${token}`)).toBe(42);
  });

  it("rejects a token re-labelled for another user", () => {
    const forged = autoPostToken(42).replace("rap_42_", "rap_43_");
    expect(verifyAutoPostToken(forged)).toBeNull();
  });

  it("rejects missing or malformed headers", () => {
    expect(verifyAutoPostToken(null)).toBeNull();
    expect(verifyAutoPostToken("Bearer nope")).toBeNull();
  });
});
