import { NextResponse } from "next/server";
import { countUnreadNotifications, listOtherFamilyPushSubscriptions } from "@/db/queries";
import { APNS_PREFIX, apnsConfigured, sendApns, sendApnsBadge } from "@/lib/apns";
import { authorizeAutoPost } from "@/lib/autoPostAuth";

// Diagnostics for the token owner (admin Mac tooling): send a test notification to the owner's
// own iPhone app registrations and report what Apple answered for each, so a missing key,
// a key without APNs enabled, or a stale token shows up as a reason instead of silence.
export async function POST(request: Request) {
  const authorized = await authorizeAutoPost(request);
  if (authorized.error) return authorized.error;
  const { user } = authorized;

  // Everyone in the family except user 0 (nobody) — then keep only the owner's own rows.
  const subs = (await listOtherFamilyPushSubscriptions(user.familyId, 0)).filter((s) => s.userId === user.id);
  const native = subs.filter((s) => s.endpoint.startsWith(APNS_PREFIX));

  // ?badge=1: no alert — just re-send the icon badge (= unread bell count) and report the count.
  if (new URL(request.url).searchParams.get("badge") === "1") {
    const unread = await countUnreadNotifications(user.id);
    const results = await sendApnsBadge(native.map((s) => s.endpoint.slice(APNS_PREFIX.length)), unread);
    return NextResponse.json({ unread, native: [...results].map(([token, r]) => ({ token: `${token.slice(0, 8)}…`, ...r })) });
  }

  const results = await sendApns(
    native.map((s) => s.endpoint.slice(APNS_PREFIX.length)),
    { title: "Roun", body: "Test notification — push is working 🎉", url: "/feed" },
  );
  return NextResponse.json({
    apnsConfigured: apnsConfigured(),
    webSubscriptions: subs.length - native.length,
    native: [...results].map(([token, r]) => ({ token: `${token.slice(0, 8)}…`, ...r })),
  });
}
