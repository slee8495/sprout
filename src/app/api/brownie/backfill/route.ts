import { NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import {
  createBackfill,
  getBackfill,
  getFamilyBilling,
  getFamilySettings,
  getUserById,
  isFamilyPaid,
  listBackfills,
  listChildren,
  listEntryDates,
  updateBackfill,
} from "@/db/queries";
import { backfillStart, ensureBackfillTable, isBackfillKind } from "@/lib/backfill";
import { isReviewAccount } from "@/lib/brownieLaunch";
import { todayInTimezone } from "@/lib/date";

async function caller() {
  const session = await auth();
  if (!session?.user?.id || !session.user.familyId) return null;
  const user = await getUserById(Number(session.user.id));
  if (!user || user.role === "viewer") return null;
  return user;
}

// What the phone needs to plan a backfill: the family's runs (free 90 days / purchased years),
// every date that already has a post (those days are skipped), today in the family's timezone,
// and the earliest kid birthday (nothing is posted for days before a child existed).
export async function GET() {
  const user = await caller();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await ensureBackfillTable();
  const [settings, runs, dates, kids, paid, billing] = await Promise.all([
    getFamilySettings(user.familyId),
    listBackfills(user.familyId),
    listEntryDates(user.familyId),
    listChildren(user.familyId),
    isFamilyPaid(user.familyId),
    getFamilyBilling(user.familyId),
  ]);
  const today = todayInTimezone(settings.timezone).iso;
  const births = kids.filter((k) => k.type === "child" && k.birthDate).map((k) => k.birthDate as string);
  return NextResponse.json({
    today,
    isPaid: paid || isReviewAccount(user.email),
    // The free 90 days unlock after the first real charge, not during the 7-day trial.
    isTrial: billing.isTrial && !isReviewAccount(user.email),
    earliestBirth: births.length && births.length === kids.filter((k) => k.type === "child").length ? births.sort()[0] : null,
    entryDates: [...new Set(dates)].sort(),
    runs: runs.map((r) => ({
      id: r.id,
      kind: r.kind,
      start: isBackfillKind(r.kind) ? backfillStart(r.kind, r.createdAt.toISOString().slice(0, 10)) : null,
      cursor: r.cursor,
      completed: !!r.completedAt,
    })),
  });
}

const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start-free") }),
  z.object({ action: z.literal("progress"), id: z.number().int(), cursor: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  z.object({ action: z.literal("complete"), id: z.number().int() }),
]);

export async function POST(request: Request) {
  const user = await caller();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  await ensureBackfillTable();
  const parsed = body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Bad request" }, { status: 400 });
  const input = parsed.data;

  if (input.action === "start-free") {
    if (!isReviewAccount(user.email) && !(await isFamilyPaid(user.familyId))) {
      return NextResponse.json({ error: "Roun Pro required", code: "pro_required" }, { status: 402 });
    }
    if ((await getFamilyBilling(user.familyId)).isTrial && !isReviewAccount(user.email)) {
      return NextResponse.json({ error: "Available after your free trial ends", code: "trial" }, { status: 402 });
    }
    const runs = await listBackfills(user.familyId);
    const existing = runs.find((r) => r.kind === "90d");
    if (existing) return NextResponse.json({ id: existing.id, already: true });
    const row = await createBackfill(user.familyId, "90d", null);
    return NextResponse.json({ id: row?.id });
  }

  const run = await getBackfill(input.id, user.familyId);
  if (!run) return NextResponse.json({ error: "Not found" }, { status: 404 });
  await updateBackfill(run.id, user.familyId, input.action === "progress" ? { cursor: input.cursor } : { completed: true });
  return NextResponse.json({ ok: true });
}
