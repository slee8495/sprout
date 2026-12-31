import { beforeEach, describe, expect, it, vi } from "vitest";

// Each run reads settings first; count runs by counting reads of "brownie.enabled".
const reads: string[] = [];
let release: () => void = () => {};
let gate = Promise.resolve();

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", isPluginAvailable: () => false },
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => {
      if (key === "brownie.enabled") {
        reads.push(key);
        await gate;
      }
      return { value: key === "brownie.enabled" ? "0" : null };
    },
    set: async () => {},
  },
}));
vi.mock("@capacitor-community/media", () => ({ Media: { getMedias: async () => ({ medias: [] }) } }));

const { runBrownie } = await import("./brownie");

describe("runBrownie", () => {
  beforeEach(() => {
    reads.length = 0;
    gate = new Promise<void>((r) => (release = r));
  });

  it("a forced run does not just join a regular run in flight", async () => {
    const regular = runBrownie();
    const forced = runBrownie({ force: true });
    expect(forced).not.toBe(regular);
    release();
    await regular;
    await forced;
    expect(reads.length).toBe(2);
  });

  it("calls of the same kind share one run", async () => {
    const a = runBrownie();
    const b = runBrownie();
    expect(b).toBe(a);
    release();
    await a;
    expect(reads.length).toBe(1);
  });
});
