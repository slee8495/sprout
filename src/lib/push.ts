import * as Sentry from "@sentry/nextjs";
import webpush from "web-push";
import { countUnreadNotifications, deletePushSubscription, listOtherFamilyPushSubscriptions } from "@/db/queries";
import { APNS_PREFIX, sendApns, sendApnsBadge, type ApnsResult } from "./apns";

const vapidPublicKey = process.env.VAPID_PUBLIC_KEY;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY;
const vapidSubject = process.env.VAPID_SUBJECT;

if (vapidPublicKey && vapidPrivateKey && vapidSubject) {
  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
}

export async function notifyFamily(
  familyId: number,
  excludeUserId: number,
  payload: { title: string; body: string; url?: string },
  visibility?: "everyone" | "inner",
) {
  const all = await listOtherFamilyPushSubscriptions(familyId, excludeUserId, visibility);
  const native = all.filter((s) => s.endpoint.startsWith(APNS_PREFIX));
  const subscriptions = all.filter((s) => !s.endpoint.startsWith(APNS_PREFIX));

  // iPhone app (APNs). Tokens Apple says are gone get dropped like expired web subscriptions.
  if (native.length) {
    try {
      // App-icon badge = each recipient's unread bell count (callers write the bell rows first).
      const unread = new Map<number, number>();
      await Promise.all(
        [...new Set(native.map((s) => s.userId))].map(async (u) => unread.set(u, await countUnreadNotifications(u))),
      );
      const badges = new Map(native.map((s) => [s.endpoint.slice(APNS_PREFIX.length), unread.get(s.userId) ?? 0]));
      const results = await sendApns([...badges.keys()], payload, badges);
      await dropGoneTokens(results);
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "apns" } });
    }
  }

  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) return;
  const json = JSON.stringify(payload);

  await Promise.all(
    subscriptions.map(async (sub) => {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          json,
        );
      } catch (err) {
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await deletePushSubscription(sub.endpoint);
        } else {
          // Anything else (bad VAPID keys, malformed payload, provider-side rejection, ...) was
          // previously swallowed here with zero visibility — surface it so real failures are
          // actually diagnosable instead of just "notifications don't show up sometimes".
          Sentry.captureException(err, { extra: { endpoint: sub.endpoint, statusCode } });
        }
      }
    }),
  );
}

// Fired when an upload gets blocked because the family is out of storage — a billing event
// with no human "actor", so it goes to everyone (no excluded user) rather than through the
// author-excluding notifyFamily() callers use for new entries/comments.
export async function notifyStorageFull(familyId: number, addonPriceLabel: string | null) {
  await notifyFamily(familyId, 0, {
    title: "📦 Storage full",
    body: addonPriceLabel
      ? `Your family's storage is full. Buy +5GB for ${addonPriceLabel} to keep saving photos and videos.`
      : "Your family's storage is full. Buy more storage in Settings to keep saving photos and videos.",
    url: "/settings",
  });
}

async function dropGoneTokens(results: Map<string, ApnsResult>) {
  await Promise.all(
    [...results].map(async ([token, r]) => {
      if (r.ok) return;
      if (r.gone) await deletePushSubscription(APNS_PREFIX + token);
      else Sentry.captureMessage(`APNs ${r.status} ${r.reason ?? ""}`, { level: "warning" });
    }),
  );
}

// Bring one member's app-icon badge back in line with their unread bell count — after they read
// notifications, or when the app opens.
export async function syncAppBadge(familyId: number, userId: number) {
  try {
    const subs = (await listOtherFamilyPushSubscriptions(familyId, 0)).filter(
      (s) => s.userId === userId && s.endpoint.startsWith(APNS_PREFIX),
    );
    if (!subs.length) return;
    const results = await sendApnsBadge(
      subs.map((s) => s.endpoint.slice(APNS_PREFIX.length)),
      await countUnreadNotifications(userId),
    );
    await dropGoneTokens(results);
  } catch (err) {
    Sentry.captureException(err, { tags: { feature: "apns" } });
  }
}
