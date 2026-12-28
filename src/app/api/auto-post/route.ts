import * as Sentry from "@sentry/nextjs";
import { put } from "@vercel/blob";
import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import {
  appendPhotosToEntry,
  createJournalEntry,
  createNotificationForUser,
  createNotificationsForFamily,
  getFamilyBilling,
  getFamilySettings,
  getFamilyStorageUsage,
  getLatestEntryDate,
  listChildren,
  listEntryDates,
} from "@/db/queries";
import { generateHashtags } from "@/lib/ai/hashtags";
import { authorizeAutoPost } from "@/lib/autoPostAuth";
import { notifyFamily } from "@/lib/push";
import { todayInTimezone } from "@/lib/date";
import { formatBytes, getStorageQuota } from "@/lib/storage";

export const maxDuration = 120;

const MAX_PHOTOS = 5;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// For the Mac loop's planning: the family's most recent published entry date (catch-up starts the
// day after it), every date in the last ~120 days that already has a published entry (so a day
// the parents posted by hand isn't auto-posted again), and today in the family's timezone.
export async function GET(request: Request) {
  const authorized = await authorizeAutoPost(request);
  if (authorized.error) return authorized.error;
  const { user } = authorized;
  const [lastEntryDate, settings, allDates] = await Promise.all([
    getLatestEntryDate(user.familyId),
    getFamilySettings(user.familyId),
    listEntryDates(user.familyId),
  ]);
  const today = todayInTimezone(settings.timezone).iso;
  const cutoff = new Date(Date.parse(today) - 120 * 86_400_000).toISOString().slice(0, 10);
  const entryDates = [...new Set(allDates.filter((d) => d >= cutoff))].sort();
  return NextResponse.json({ lastEntryDate, today, entryDates });
}

// The daily auto-post from the Mac loop (automation/auto_post): it picks today's 3-5 best photos
// from the iCloud Photos library and sends them here. The entry goes up published with AI
// hashtags as its only text — the parent opens it later and writes the words. The whole family
// gets the usual new-entry push/bell (2026-12-27 owner's call), plus a Mac-side push to the parent.
//
// multipart/form-data: photos (1-5 files, resized JPEG), entryDate? (YYYY-MM-DD, default today in
// the family's timezone), childIds? ("1,2", default every kid of type "child", else every kid),
// appendTo? (an entry id: add the photos to that auto-post instead of creating a new one).
export async function POST(request: Request) {
  const authorized = await authorizeAutoPost(request);
  if (authorized.error) return authorized.error;
  const { user } = authorized;
  const familyId = user.familyId;

  const form = await request.formData();
  const files = form.getAll("photos").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return NextResponse.json({ error: "No photos" }, { status: 400 });
  if (files.length > MAX_PHOTOS) {
    return NextResponse.json({ error: `At most ${MAX_PHOTOS} photos` }, { status: 400 });
  }
  if (files.some((f) => !ALLOWED_TYPES.has(f.type))) {
    return NextResponse.json({ error: "Photos must be JPEG, PNG or WebP" }, { status: 400 });
  }

  const [settings, kids, used, billing] = await Promise.all([
    getFamilySettings(familyId),
    listChildren(familyId),
    getFamilyStorageUsage(familyId),
    getFamilyBilling(familyId),
  ]);

  const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
  const quota = getStorageQuota(billing);
  if (used + totalBytes > quota) {
    return NextResponse.json(
      { error: `Storage limit reached (${formatBytes(used)} / ${formatBytes(quota)})` },
      { status: 409 },
    );
  }

  const entryDateField = String(form.get("entryDate") ?? "");
  const entryDate = /^\d{4}-\d{2}-\d{2}$/.test(entryDateField)
    ? entryDateField
    : todayInTimezone(settings.timezone).iso;

  const requested = String(form.get("childIds") ?? "")
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const subjects = requested.length
    ? kids.filter((k) => requested.includes(k.id))
    : kids.some((k) => k.type === "child")
      ? kids.filter((k) => k.type === "child")
      : kids;
  if (requested.length && subjects.length !== requested.length) {
    return NextResponse.json({ error: "Unknown child id" }, { status: 400 });
  }

  const bytes = await Promise.all(files.map(async (f) => new Uint8Array(await f.arrayBuffer())));

  const uploaded = await Promise.all(
    files.map(async (f, i) => {
      const ext = f.type === "image/png" ? "png" : f.type === "image/webp" ? "webp" : "jpg";
      const blob = await put(`auto-post/${entryDate}-${i + 1}.${ext}`, Buffer.from(bytes[i]), {
        access: "public",
        addRandomSuffix: true,
        contentType: f.type,
      });
      return { url: blob.url, sizeBytes: f.size };
    }),
  );

  // Late photos for a day already auto-posted (taken after the evening run, or synced late from
  // iCloud): add them to that entry instead of making a second post. No hashtags, no notification.
  const appendTo = Number(form.get("appendTo") ?? 0);
  if (appendTo > 0) {
    const added = await appendPhotosToEntry(appendTo, familyId, user.id, uploaded);
    if (added === null) return NextResponse.json({ error: "Entry not found" }, { status: 404 });
    revalidatePath("/");
    revalidatePath("/feed");
    return NextResponse.json({ entryId: appendTo, entryDate, added, url: `/feed?entry=${appendTo}` });
  }

  let hashtags: string[] = [];
  try {
    hashtags = await generateHashtags({
      locale: user.locale,
      entryDate,
      subjects: subjects.map((s) => ({ name: s.name, type: s.type, birthDate: s.birthDate })),
      images: bytes,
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

  // Same notifications a hand-written entry sends (web push + bell), but to the whole family
  // including the author — the post came from the Mac loop, not from anyone's hands. A catch-up run
  // sends notify=0 so a month of backfilled days doesn't ping everyone thirty times.
  if (form.get("notify") !== "0") {
    const label = subjects.length ? `[${subjects.map((s) => s.name).join(", ")}]` : "[Parents]";
    const payload = {
      title: `${label} 📷 ${uploaded.length} photos`,
      body: hashtags.length ? hashtags.join(" ") : `New photos from ${entryDate}`,
      url: `/feed?entry=${entry.id}`,
    };
    await Promise.all([
      notifyFamily(familyId, 0, payload),
      createNotificationsForFamily(familyId, user.id, payload),
      createNotificationForUser(familyId, user.id, payload),
    ]).catch((err) => Sentry.captureException(err, { tags: { feature: "auto-post" } }));
  }

  revalidatePath("/");
  revalidatePath("/feed");

  return NextResponse.json({ entryId: entry.id, entryDate, hashtags, photos: uploaded.length, url: `/feed?entry=${entry.id}` });
}
