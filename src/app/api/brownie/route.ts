import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { getBackfill, getFamilyBilling, getUserById, isFamilyPaid, listEntryPhotoUrls } from "@/db/queries";
import { ENTRY_MAX, pickLatePhotos, pickPhotos } from "@/lib/ai/pickPhotos";
import { publishAutoPost } from "@/lib/autoPostPublish";
import { backfillStart, ensureBackfillTable, isBackfillKind } from "@/lib/backfill";
import { isReviewAccount } from "@/lib/brownieLaunch";

export const maxDuration = 120;

const MAX_CANDIDATES = 12;
const ALLOWED_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// Brownie, the in-app daily auto-post (Roun Pro). The app sends up to 12 of the day's photos
// (resized on the phone); the server picks 3-5, adds AI hashtags, posts them dated to that day and
// notifies the family (unless notify=0). Same publishing path as the Mac loop's /api/auto-post.
//
// multipart/form-data: photos (1-12 JPEGs), entryDate (YYYY-MM-DD, the day they were taken),
// notify? ("0" = no family push).
export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id || !session.user.familyId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const user = await getUserById(Number(session.user.id));
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (user.role === "viewer") {
    return NextResponse.json({ error: "View-only members can't post" }, { status: 403 });
  }
  const form = await request.formData();

  // backfill=<run id>: a day from a "fill in the past" run. A purchased run works without Pro (it
  // was paid for); the free 90-day run, and the daily post, need Pro.
  const backfillId = Number(form.get("backfill") ?? 0) || null;
  let run: Awaited<ReturnType<typeof getBackfill>> | null = null;
  if (backfillId) {
    await ensureBackfillTable();
    run = await getBackfill(backfillId, user.familyId);
    if (!run || run.completedAt || !isBackfillKind(run.kind)) {
      return NextResponse.json({ error: "Backfill not available" }, { status: 404 });
    }
    if (run.kind === "90d" && !isReviewAccount(user.email) && (await getFamilyBilling(user.familyId)).isTrial) {
      return NextResponse.json({ error: "Available after your free trial ends", code: "trial" }, { status: 402 });
    }
  }
  if ((!run || run.kind === "90d") && !isReviewAccount(user.email) && !(await isFamilyPaid(user.familyId))) {
    return NextResponse.json({ error: "Brownie is part of Roun Pro", code: "pro_required" }, { status: 402 });
  }

  const files = form.getAll("photos").filter((f): f is File => f instanceof File && f.size > 0);
  if (!files.length) return NextResponse.json({ error: "No photos" }, { status: 400 });
  if (files.length > MAX_CANDIDATES) {
    return NextResponse.json({ error: `At most ${MAX_CANDIDATES} photos` }, { status: 400 });
  }
  if (files.some((f) => !ALLOWED_TYPES.has(f.type))) {
    return NextResponse.json({ error: "Photos must be JPEG, PNG or WebP" }, { status: 400 });
  }
  const entryDate = String(form.get("entryDate") ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(entryDate)) {
    return NextResponse.json({ error: "entryDate must be YYYY-MM-DD" }, { status: 400 });
  }

  if (run && isBackfillKind(run.kind)) {
    const start = backfillStart(run.kind, run.createdAt.toISOString().slice(0, 10));
    if (entryDate < start || entryDate >= run.createdAt.toISOString().slice(0, 10)) {
      return NextResponse.json({ error: "Date outside this backfill" }, { status: 400 });
    }
  }

  const candidates = await Promise.all(
    files.map(async (f) => ({ bytes: new Uint8Array(await f.arrayBuffer()), type: f.type })),
  );

  // appendTo=<entry id>: photos from a day already posted that reached the phone later. The AI
  // keeps 0-2 that add a different moment (or tops a thin 1-2 photo post up to 3-5); they join that
  // entry quietly (no hashtags, no push). The answer always says how many were looked at and added.
  const appendTo = Number(form.get("appendTo") ?? 0) || null;
  if (appendTo) {
    const existing = await listEntryPhotoUrls(appendTo, user.familyId);
    if (!existing.length) return NextResponse.json({ error: "Entry not found" }, { status: 404 });
    const checked = candidates.length;
    if (existing.length >= ENTRY_MAX) return NextResponse.json({ added: 0, checked, full: true });
    let late: number[] = [];
    try {
      late = await pickLatePhotos({
        entryDate,
        existing: existing.map((u) => new URL(u)),
        existingCount: existing.length,
        images: candidates.map((c) => c.bytes),
      });
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "brownie-late" } });
      return NextResponse.json({ error: "Couldn't judge the photos" }, { status: 503 });
    }
    console.log(`[brownie-late] user=${user.id} entry=${appendTo} date=${entryDate} had=${existing.length} checked=${checked} picked=${late.length}`);
    if (!late.length) return NextResponse.json({ added: 0, checked });
    const appended = await publishAutoPost({
      user: { id: user.id, familyId: user.familyId, locale: user.locale },
      photos: late.map((i) => candidates[i]),
      entryDate,
      notify: false,
      appendTo,
    });
    return appended.ok
      ? NextResponse.json({ ...appended.data, checked })
      : NextResponse.json({ error: appended.error }, { status: appended.status });
  }

  let picks: number[];
  try {
    picks = await pickPhotos({ entryDate, images: candidates.map((c) => c.bytes), allowNone: !!run });
  } catch (err) {
    Sentry.captureException(err, { tags: { feature: "brownie" } });
    picks = candidates.slice(0, 4).map((_, i) => i);
  }

  // Backfill day with no child or pet in any photo: nothing to post.
  if (run && !picks.length) return NextResponse.json({ skipped: true, entryDate, candidates: candidates.length });

  const result = await publishAutoPost({
    user: { id: user.id, familyId: user.familyId, locale: user.locale },
    photos: picks.map((i) => candidates[i]),
    entryDate,
    // Backfilled days never ping the family: a year of old days would be hundreds of pushes.
    notify: !run && form.get("notify") !== "0",
  });
  return result.ok
    ? NextResponse.json({ ...result.data, candidates: candidates.length })
    : NextResponse.json({ error: result.error }, { status: result.status });
}
