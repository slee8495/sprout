import { NextResponse } from "next/server";
import { auth } from "@/auth";

// Brownie diagnostics: after a forced run (the "post now" button, the reminder tap) the phone sends
// what it saw — per-day photo counts, which step each day stopped at, the outcome. Counts and dates
// only, no photos. Logged so a "nothing went up" can be read in the Vercel logs.
export async function POST(request: Request) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const body = (await request.text()).slice(0, 4000);
  console.log(`[brownie-diag] user=${session.user.id} ${body}`);
  return new NextResponse(null, { status: 204 });
}
