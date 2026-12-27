import * as Sentry from "@sentry/nextjs";
import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { z } from "zod";
import { listEntriesForHashtagging, setEntryBody } from "@/db/queries";
import { generateHashtags, hasHashtags } from "@/lib/ai/hashtags";
import { authorizeAutoPost } from "@/lib/autoPostAuth";

export const maxDuration = 300;

const requestSchema = z.union([
  // Tag the next page of the token owner's published entries after `cursor` (an entry id).
  // `dryRun` returns the proposed tags without writing anything.
  z.object({
    cursor: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(20).default(10),
    dryRun: z.boolean().default(false),
  }),
  // Undo: put bodies back exactly as the backfill returned them in `before`.
  z.object({ restore: z.array(z.object({ id: z.number().int(), body: z.string().max(10000) })).max(200) }),
]);

// One-off hashtag backfill over everything the token owner has posted, driven page by page from
// the Mac (automation/auto_post/backfill_hashtags.py) so each request stays well under the
// function time limit. Entries that already carry a hashtag are skipped, so re-running is safe.
// Tags are appended on their own line; the response echoes each original body for undo.
export async function POST(request: Request) {
  const authorized = await authorizeAutoPost(request);
  if (authorized.error) return authorized.error;
  const { user } = authorized;

  const parsed = requestSchema.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  if ("restore" in parsed.data) {
    let restored = 0;
    for (const { id, body } of parsed.data.restore) {
      if (await setEntryBody(id, user.familyId, user.id, body)) restored++;
    }
    revalidatePath("/");
    revalidatePath("/feed");
    return NextResponse.json({ restored });
  }

  const { cursor, limit, dryRun } = parsed.data;
  const entries = await listEntriesForHashtagging(user.familyId, user.id, cursor, limit);

  const results = await Promise.all(
    entries.map(async (entry) => {
      if (hasHashtags(entry.body)) return { id: entry.id, status: "skipped" as const };
      try {
        const hashtags = await generateHashtags({
          locale: user.locale,
          entryDate: entry.entryDate,
          subjects: entry.children.map((c) => ({ name: c.name, type: c.type, birthDate: c.birthDate })),
          title: entry.title,
          body: entry.body,
          milestone: entry.milestoneLabel,
          images: entry.photos.slice(0, 3).map((p) => new URL(p.url)),
        });
        if (!hashtags.length) return { id: entry.id, status: "empty" as const };
        const after = entry.body.trim() ? `${entry.body.trimEnd()}\n\n${hashtags.join(" ")}` : hashtags.join(" ");
        if (!dryRun) await setEntryBody(entry.id, user.familyId, user.id, after);
        return { id: entry.id, status: dryRun ? ("proposed" as const) : ("tagged" as const), hashtags, before: entry.body };
      } catch (err) {
        Sentry.captureException(err, { tags: { feature: "hashtag-backfill" }, extra: { entryId: entry.id } });
        return { id: entry.id, status: "error" as const, error: (err as Error).message };
      }
    }),
  );

  if (!dryRun) {
    revalidatePath("/");
    revalidatePath("/feed");
  }

  return NextResponse.json({
    results,
    nextCursor: entries.length === limit ? entries[entries.length - 1].id : null,
  });
}
