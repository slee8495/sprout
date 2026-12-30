import { generateText, Output } from "ai";
import { z } from "zod";
import { CHAT_MODEL } from "./model";

export const PICK_MIN = 3;
export const PICK_MAX = 5;

// Brownie's eye: from up to a dozen of the day's photos, keep the 3-5 that best tell the day —
// faces and expressions visible, in focus, different moments; no blurry shots, receipts,
// documents, food-only or near-duplicates. Returns indices into `images`, in the order given.
// `allowNone` (backfill): old days may hold no family moment at all (screenshots of work, a trip
// before the baby) — then the answer can be empty and nothing is posted for that day.
export async function pickPhotos(input: { entryDate: string; images: Uint8Array[]; allowNone?: boolean }): Promise<number[]> {
  const n = input.images.length;
  if (n <= PICK_MIN && !input.allowNone) return input.images.map((_, i) => i);

  const { output } = await generateText({
    model: CHAT_MODEL,
    output: Output.object({ schema: z.object({ picks: z.array(z.number().int()).max(10) }) }),
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `These are ${n} photos a parent took on ${input.entryDate}, numbered 0 to ${n - 1} in order. ` +
              `Pick the ${PICK_MIN} to ${PICK_MAX} that best keep this day in a family baby journal: the child's face ` +
              `and expression visible, in focus, moments that differ from each other, what happened that day. ` +
              `Leave out blurry shots, receipts, documents, screenshots, food-only photos and near-duplicates. ` +
              (input.allowNone
                ? `If none of the photos shows the family's child or pet, answer with an empty list. `
                : ``) +
              `Answer with the photo numbers.`,
          },
          ...input.images.map((image) => ({ type: "file" as const, mediaType: "image", data: image })),
        ],
      },
    ],
  });

  const picks = [...new Set(output.picks.filter((i) => Number.isInteger(i) && i >= 0 && i < n))].slice(0, PICK_MAX);
  if (!picks.length && input.allowNone) return [];
  // A model that returns nothing usable still leaves the day posted: fall back to an even spread.
  if (!picks.length) {
    const step = n / Math.min(PICK_MAX, n);
    return Array.from({ length: Math.min(PICK_MAX, n) }, (_, i) => Math.floor(i * step));
  }
  return picks.sort((a, b) => a - b);
}

export const LATE_MAX = 2;

// Late photos for a day that's already posted (taken after the evening run, or synced late): which
// of the new ones add a different, good moment next to what's already up? Often none.
export async function pickLatePhotos(input: { entryDate: string; existing: URL[]; images: Uint8Array[] }): Promise<number[]> {
  const n = input.images.length;
  if (!n) return [];
  const { output } = await generateText({
    model: CHAT_MODEL,
    output: Output.object({ schema: z.object({ picks: z.array(z.number().int()).max(LATE_MAX) }) }),
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `A family baby journal already has a post for ${input.entryDate} with the first ${input.existing.length} photos below. ` +
              `The last ${n} photos (numbered 0 to ${n - 1}) were taken the same day but arrived later. ` +
              `Pick at most ${LATE_MAX} of the new photos that add a clearly different moment, with the child visible and in focus. ` +
              `If they are similar to what's already posted, blurry, or not about the child or pet, answer with an empty list.`,
          },
          ...input.existing.slice(0, 5).map((url) => ({ type: "file" as const, mediaType: "image", data: url })),
          ...input.images.map((image) => ({ type: "file" as const, mediaType: "image", data: image })),
        ],
      },
    ],
  });
  return [...new Set(output.picks.filter((i) => Number.isInteger(i) && i >= 0 && i < n))].slice(0, LATE_MAX);
}
