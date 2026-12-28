import { NextResponse } from "next/server";
import { getFamilySettings, getLatestEntryDate, listEntryDates } from "@/db/queries";
import { authorizeAutoPost } from "@/lib/autoPostAuth";
import { publishAutoPost } from "@/lib/autoPostPublish";
import { todayInTimezone } from "@/lib/date";

export const maxDuration = 120;

const MAX_PHOTOS = 5;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// For the Mac loop's planning: the family's most recent published entry date (catch-up starts the
// day after it), every date in the last ~120 days that already has a published entry, and today
// in the family's timezone.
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

// The daily auto-post from the Mac loop (automation/auto_post): it picks the day's 3-5 best photos
// from the iCloud Photos library and sends them here (publishAutoPost does the rest).
//
// multipart/form-data: photos (1-5 files, resized JPEG), entryDate? (YYYY-MM-DD, default today in
// the family's timezone), childIds? ("1,2"), notify? ("0" = no family push, for catch-up runs),
// appendTo? (an entry id: add the photos to that auto-post instead of creating a new one).
export async function POST(request: Request) {
  const authorized = await authorizeAutoPost(request);
  if (authorized.error) return authorized.error;
  const { user } = authorized;

  const form = await request.formData();
  const files = form.getAll("photos").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return NextResponse.json({ error: "No photos" }, { status: 400 });
  if (files.length > MAX_PHOTOS) {
    return NextResponse.json({ error: `At most ${MAX_PHOTOS} photos` }, { status: 400 });
  }
  if (files.some((f) => !ALLOWED_TYPES.has(f.type))) {
    return NextResponse.json({ error: "Photos must be JPEG, PNG or WebP" }, { status: 400 });
  }

  const result = await publishAutoPost({
    user: { id: user.id, familyId: user.familyId, locale: user.locale },
    photos: await Promise.all(files.map(async (f) => ({ bytes: new Uint8Array(await f.arrayBuffer()), type: f.type }))),
    entryDate: String(form.get("entryDate") ?? ""),
    childIds: String(form.get("childIds") ?? "")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0),
    notify: form.get("notify") !== "0",
    appendTo: Number(form.get("appendTo") ?? 0) || undefined,
  });
  return result.ok
    ? NextResponse.json(result.data)
    : NextResponse.json({ error: result.error }, { status: result.status });
}
