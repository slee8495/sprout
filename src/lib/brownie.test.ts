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

const { runBrownie, getLastBrownieTrace, brownieTraceLine, fitUploadBudget, UPLOAD_BUDGET } = await import("./brownie");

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

  it("a forced run leaves a trace with what it saw for each day, and reports it", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      sent.push(`${url} ${JSON.parse(String(init.body)).stage}`);
      return new Response(null, { status: 204 });
    });
    release();
    const result = await runBrownie({ force: true });
    vi.unstubAllGlobals();
    expect(result).toMatchObject({ status: "nothing", window: true });
    const trace = getLastBrownieTrace()!;
    expect(trace.force).toBe(true);
    expect(trace.listed).toBe(0);
    expect(Object.values(trace.days).map((d) => d.step)).toEqual(["no-photos", "no-photos", "no-photos", "no-photos"]);
    expect(sent).toEqual(["/api/brownie/diag start", "/api/brownie/diag end"]);
  });
});

describe("brownieTraceLine", () => {
  it("lists the photos found per day, oldest first", () => {
    const line = brownieTraceLine({
      force: true,
      today: "2026-12-31",
      tzOffset: 480,
      days: { "2026-12-31": { photos: 5, step: "upload" }, "2026-12-29": { photos: 0, step: "no-photos" }, "2026-12-28": { step: "marked-none" } },
    });
    expect(line).toBe("12/29 0 · 12/31 5");
  });
});

describe("fitUploadBudget", () => {
  const sizes = (bs: { size: number }[]) => bs.map((b) => b.size);
  it("a 12-photo day like 12/30 (~5.4 MB) is cut under the 4.5 MB request limit", () => {
    const day = Array.from({ length: 12 }, (_, i) => ({ size: 380_000 + i * 15_000 }));
    expect(day.reduce((n, b) => n + b.size, 0)).toBeGreaterThan(4_500_000);
    const kept = fitUploadBudget(day);
    expect(kept.reduce((n, b) => n + b.size, 0)).toBeLessThanOrEqual(UPLOAD_BUDGET);
    expect(UPLOAD_BUDGET).toBeLessThan(4_500_000);
    expect(kept.length).toBeGreaterThanOrEqual(3);
  });
  it("drops the largest first, keeps order, never empties", () => {
    expect(sizes(fitUploadBudget([{ size: 5 }, { size: 9 }, { size: 4 }], 10))).toEqual([5, 4]);
    expect(sizes(fitUploadBudget([{ size: 50 }], 10))).toEqual([50]);
    expect(sizes(fitUploadBudget([{ size: 1 }, { size: 2 }], 10))).toEqual([1, 2]);
  });
});
