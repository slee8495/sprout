import { describe, expect, it, vi } from "vitest";
import { lateRange } from "./ai/pickPhotos";

vi.mock("ai", () => ({ generateText: vi.fn(), Output: { object: vi.fn() } }));
vi.mock("./ai/model", () => ({ CHAT_MODEL: "test" }));

// Today is already posted (entry 272) and every one of today's photos is already "seen" — what the
// run the app starts on open leaves behind. A tap on "post today now" must still show them to the server.
const now = new Date();
const p = (n: number) => String(n).padStart(2, "0");
const today = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
const ids = ["a", "b", "c", "d", "e"];
const store: Record<string, string> = {
  "brownie.enabled": "1",
  "brownie.done": JSON.stringify({ [today]: 272 }),
  "brownie.seen": JSON.stringify({ [today]: ids }),
};

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => "ios", isPluginAvailable: () => false, convertFileSrc: (s: string) => s },
}));
vi.mock("@capacitor/preferences", () => ({
  Preferences: {
    get: async ({ key }: { key: string }) => ({ value: store[key] ?? null }),
    set: async ({ key, value }: { key: string; value: string }) => void (store[key] = value),
  },
}));
vi.mock("@capacitor-community/media", () => ({
  Media: {
    getMedias: async () => ({
      medias: ids.map((identifier, i) => ({
        identifier,
        creationDate: new Date(now.getFullYear(), now.getMonth(), now.getDate(), 8 + i).toISOString(),
        fullWidth: 4032,
        fullHeight: 3024,
        data: "data:image/jpeg;base64,AAAA",
      })),
    }),
    getMediaByIdentifier: async () => {
      throw new Error("no file access in tests");
    },
  },
}));

const { runBrownie, brownieRunMessage } = await import("./brownie");

describe("lateRange", () => {
  it("tops a thin post up to a normal 3-5", () => {
    expect(lateRange(1)).toEqual({ min: 2, max: 4 });
    expect(lateRange(2)).toEqual({ min: 1, max: 3 });
  });
  it("adds at most 2 to a full post, none once it holds 8", () => {
    expect(lateRange(4)).toEqual({ min: 0, max: 2 });
    expect(lateRange(7)).toEqual({ min: 0, max: 1 });
    expect(lateRange(8)).toEqual({ min: 0, max: 0 });
  });
});

describe("post today now, after today is posted", () => {
  it("sends today's photos again (even if all seen) and says how many were added", async () => {
    const posts: FormData[] = [];
    let added = 2;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url === "/api/brownie") {
        posts.push(init.body as FormData);
        return Response.json({ added, checked: 5 });
      }
      return new Response(null, { status: 204 });
    });
    const t = (s: string) => s;

    const result = await runBrownie({ force: true });
    expect(posts).toHaveLength(1);
    expect(posts[0].get("appendTo")).toBe("272");
    expect(posts[0].getAll("photos")).toHaveLength(5);
    expect(result).toEqual({ status: "posted", days: [{ date: today, photos: 2, hashtags: [], entryId: 272, late: true }] });
    expect(brownieRunMessage(result, t)).toBe("Brownie added 2 more photos to your post.");

    added = 0;
    const again = await runBrownie({ force: true });
    expect(posts).toHaveLength(2);
    expect(again).toMatchObject({ status: "nothing", today: "done", looked: 5 });
    expect(brownieRunMessage(again, t)).toMatch(/looked at today's photos again/);

    // A regular run (app open) only sends photos it hasn't seen: none here.
    await runBrownie();
    expect(posts).toHaveLength(2);
    vi.unstubAllGlobals();
  });
});
