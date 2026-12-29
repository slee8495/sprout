import { createHmac, timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@/auth";
import { getUserById, listPhotoMonths, listPhotosForExport } from "@/db/queries";
import { zipStream, type ZipEntry } from "@/lib/zipStream";

export const maxDuration = 300;

// "Download all photos": one ZIP per month, a folder per day inside (2026-12-25/1.jpg …).
//   GET                     → the months that have photos, each with a signed download link
//   GET ?month=YYYY-MM&…sig → that month's ZIP, streamed
// Links are signed (1 hour) rather than cookie-only so the iPhone app can hand them to the system
// browser, which doesn't share the app's login.
const BLOB_HOST_SUFFIX = ".public.blob.vercel-storage.com";
const LINK_TTL_S = 60 * 60;

function sign(userId: number, month: string, exp: number) {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return createHmac("sha256", secret).update(`photo-export:${userId}:${month}:${exp}`).digest("base64url");
}

function verify(userId: number, month: string, exp: number, sig: string) {
  if (!Number.isFinite(exp) || exp < Date.now() / 1000) return false;
  const a = Buffer.from(sign(userId, month, exp));
  const b = Buffer.from(sig);
  return a.length === b.length && timingSafeEqual(a, b);
}

function monthRange(month: string) {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams;
  const month = q.get("month");

  if (!month) {
    const session = await auth();
    if (!session?.user?.id || !session.user.familyId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    const userId = Number(session.user.id);
    const months = await listPhotoMonths(session.user.familyId, session.user.tier ?? "inner");
    const exp = Math.floor(Date.now() / 1000) + LINK_TTL_S;
    const origin = request.nextUrl.origin;
    return NextResponse.json({
      months: months.map((m) => ({
        ...m,
        url: `${origin}/api/export/photos?month=${m.month}&u=${userId}&exp=${exp}&sig=${sign(userId, m.month, exp)}`,
      })),
    });
  }

  if (!/^\d{4}-\d{2}$/.test(month)) return NextResponse.json({ error: "month must be YYYY-MM" }, { status: 400 });

  // Signed link, or a logged-in session for the same user.
  let userId = Number(q.get("u"));
  if (!(userId && verify(userId, month, Number(q.get("exp")), q.get("sig") ?? ""))) {
    const session = await auth();
    if (!session?.user?.id) return NextResponse.json({ error: "Link expired — open the download screen again" }, { status: 401 });
    userId = Number(session.user.id);
  }
  const user = await getUserById(userId);
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { from, to } = monthRange(month);
  const rows = await listPhotosForExport(user.familyId, from, to, user.tier);

  async function* files(): AsyncGenerator<ZipEntry> {
    const perDay = new Map<string, number>();
    for (const row of rows) {
      let url: URL;
      try {
        url = new URL(row.url);
      } catch {
        continue;
      }
      if (!url.hostname.endsWith(BLOB_HOST_SUFFIX)) continue;
      const res = await fetch(url).catch(() => null);
      if (!res?.ok) continue;
      const n = (perDay.get(row.entryDate) ?? 0) + 1;
      perDay.set(row.entryDate, n);
      const ext = (url.pathname.match(/\.(jpe?g|png|webp|heic|gif)$/i)?.[1] ?? "jpg").toLowerCase();
      yield { name: `${row.entryDate}/${n}.${ext}`, day: row.entryDate, data: new Uint8Array(await res.arrayBuffer()) };
    }
  }

  return new NextResponse(zipStream(files()), {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="Roun-photos-${month}.zip"`,
      "Cache-Control": "private, no-store",
    },
  });
}
