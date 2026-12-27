import { generateText, Output } from "ai";
import { z } from "zod";
import type { Locale } from "@/lib/i18n";
import { CHAT_MODEL } from "./model";

const LANGUAGE: Record<Locale, string> = {
  en: "English",
  ko: "Korean",
  zh: "Simplified Chinese",
  ja: "Japanese",
  es: "Spanish",
};

export type HashtagInput = {
  locale: Locale;
  entryDate: string;
  subjects: { name: string; type: string; birthDate: string | null }[];
  title?: string | null;
  body?: string | null;
  milestone?: string | null;
  // Photos to look at: raw bytes (fresh uploads) or public blob URLs (existing entries).
  images: (Uint8Array | URL)[];
};

const MAX_TAGS = 6;

// Hashtags only — never captions. The parent writes the words themselves; this just gives each
// entry a few searchable tags (activity, place, mood, stage) in the family's own language.
export async function generateHashtags(input: HashtagInput): Promise<string[]> {
  const language = LANGUAGE[input.locale] ?? "English";
  const subjects = input.subjects
    .map((s) => `${s.name} (${s.type}${s.birthDate ? `, born ${s.birthDate}` : ""})`)
    .join(", ");
  const context = [
    `Entry date: ${input.entryDate}`,
    subjects && `About: ${subjects}`,
    input.milestone && `Milestone: ${input.milestone}`,
    input.title && `Title: ${input.title}`,
    input.body?.trim() && `Text: ${input.body.trim().slice(0, 1500)}`,
  ]
    .filter(Boolean)
    .join("\n");

  const { output } = await generateText({
    model: CHAT_MODEL,
    output: Output.object({ schema: z.object({ hashtags: z.array(z.string()).max(10) }) }),
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text:
              `You tag entries in a private family baby/pet journal. Give 3-${MAX_TAGS} hashtags in ${language} ` +
              `for this entry, based on the photos and text: what is happening, where, the mood, the season, ` +
              `the stage of growth (e.g. age in months if the birth date allows). Short, natural tags a parent ` +
              `would search for later. No spaces inside a tag, no generic filler like #baby #cute #love, no ` +
              `captions or sentences, do not repeat a tag already in the text.\n\n${context}`,
          },
          ...input.images.slice(0, 5).map((image) => ({ type: "file" as const, mediaType: "image", data: image })),
        ],
      },
    ],
  });

  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of output.hashtags) {
    const tag = "#" + raw.replace(/^#+/, "").replace(/[\s#.,!?]+/g, "");
    if (tag.length < 2 || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    tags.push(tag);
    if (tags.length === MAX_TAGS) break;
  }
  return tags;
}

export function hasHashtags(body: string): boolean {
  return /(^|\s)#[^\s#]+/u.test(body);
}
