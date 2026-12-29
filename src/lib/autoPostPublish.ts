import * as Sentry from "@sentry/nextjs";
import { put } from "@vercel/blob";
import { revalidatePath } from "next/cache";
import {
  appendPhotosToEntry,
  createJournalEntry,
  createNotificationForUser,
  createNotificationsForFamily,
  getFamilyBilling,
  getFamilySettings,
  getFamilyStorageUsage,
  listChildren,
} from "@/db/queries";
import type { Locale } from "@/lib/i18n";
import { generateHashtags } from "@/lib/ai/hashtags";
import { todayInTimezone } from "@/lib/date";
import { notifyFamily } from "@/lib/push";
import { formatBytes, getStorageQuota } from "@/lib/storage";

export type AutoPostPhoto = { bytes: Uint8Array; type: string };

export type AutoPostResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: number; error: string };

// Shared by the Mac loop (/api/auto-post, token auth) and Brownie in the app (/api/brownie,
// session auth): store the photos, write an entry whose only text is AI hashtags, and send the
// family the same push + bell a hand-written entry sends (the author included — nobody typed it).
// `appendTo` instead adds the photos to an existing auto-post (late photos): no hashtags, no ping.
export async function publishAutoPost(input: {
  user: { id: number; familyId: number; locale: Locale };
  photos: AutoPostPhoto[];
  entryDate?: string;
  childIds?: number[];
  notify: boolean;
  appendTo?: number;
}): Promise<AutoPostResult> {
  const { user, photos } = input;
  const familyId = user.familyId;

  const [settings, kids, used, billing] = await Promise.all([
    getFamilySettings(familyId),
    listChildren(familyId),
    getFamilyStorageUsage(familyId),
    getFamilyBilling(familyId),
  ]);

  const totalBytes = photos.reduce((sum, p) => sum + p.bytes.byteLength, 0);
  const quota = getStorageQuota(billing);
  if (used + totalBytes > quota) {
    return { ok: false, status: 409, error: `Storage limit reached (${formatBytes(used)} / ${formatBytes(quota)})` };
  }

  const entryDate =
    input.entryDate && /^\d{4}-\d{2}-\d{2}$/.test(input.entryDate)
      ? input.entryDate
      : todayInTimezone(settings.timezone).iso;

  const requested = input.childIds ?? [];
  const subjects = requested.length
    ? kids.filter((k) => requested.includes(k.id))
    : kids.some((k) => k.type === "child")
      ? kids.filter((k) => k.type === "child")
      : kids;
  if (requested.length && subjects.length !== requested.length) {
    return { ok: false, status: 400, error: "Unknown child id" };
  }

  const uploaded = await Promise.all(
    photos.map(async (p, i) => {
      const ext = p.type === "image/png" ? "png" : p.type === "image/webp" ? "webp" : "jpg";
      const blob = await put(`auto-post/${entryDate}-${i + 1}.${ext}`, Buffer.from(p.bytes), {
        access: "public",
        addRandomSuffix: true,
        contentType: p.type,
      });
      return { url: blob.url, sizeBytes: p.bytes.byteLength };
    }),
  );

  if (input.appendTo && input.appendTo > 0) {
    const added = await appendPhotosToEntry(input.appendTo, familyId, user.id, uploaded);
    if (added === null) return { ok: false, status: 404, error: "Entry not found" };
    revalidatePath("/");
    revalidatePath("/feed");
    return { ok: true, data: { entryId: input.appendTo, entryDate, added, url: `/feed?entry=${input.appendTo}` } };
  }

  let hashtags: string[] = [];
  try {
    hashtags = await generateHashtags({
      locale: user.locale,
      entryDate,
      subjects: subjects.map((s) => ({ name: s.name, type: s.type, birthDate: s.birthDate })),
      images: photos.map((p) => p.bytes),
    });
  } catch (err) {
    // Still post the photos — the parent is about to write the text anyway.
    Sentry.captureException(err, { tags: { feature: "auto-post" } });
  }

  const entry = await createJournalEntry({
    familyId,
    authorId: user.id,
    audience: subjects.length ? "child" : "parents",
    childIds: subjects.map((s) => s.id),
    entryDate,
    body: hashtags.join(" "),
    photos: uploaded,
  });

  if (input.notify) {
    const label = subjects.length ? `[${subjects.map((s) => s.name).join(", ")}]` : "[Parents]";
    const payload = {
      title: `${label} 📷 ${uploaded.length} photos`,
      body: hashtags.length ? hashtags.join(" ") : `New photos from ${entryDate}`,
      url: `/feed?entry=${entry.id}`,
    };
    // Bell rows first: the push carries each member's unread count as the app-icon badge.
    await Promise.all([
      createNotificationsForFamily(familyId, user.id, payload),
      createNotificationForUser(familyId, user.id, payload),
    ])
      .then(() => notifyFamily(familyId, 0, payload))
      .catch((err) => Sentry.captureException(err, { tags: { feature: "auto-post" } }));
  }

  revalidatePath("/");
  revalidatePath("/feed");

  return {
    ok: true,
    data: { entryId: entry.id, entryDate, hashtags, photos: uploaded.length, url: `/feed?entry=${entry.id}` },
  };
}
