"use client";

import * as Sentry from "@sentry/nextjs";
import { Capacitor } from "@capacitor/core";
import { useEffect } from "react";
import { App } from "@capacitor/app";
import { openedFromNotification, refreshAppBadge, registerNativePushToken } from "./actions";

// Lock-screen notifications in the Roun iPhone app (APNs). The web-push path (PushNotifications)
// can't run inside the app's web view, so on native this asks once, registers the device token
// with the server, and opens the post a notification points at when it's tapped. Only builds that
// ship the PushNotifications plugin do anything here.
export function NativePush() {
  useEffect(() => {
    if (!Capacitor.isNativePlatform() || !Capacitor.isPluginAvailable("PushNotifications")) return;
    let cleanup: (() => void) | undefined;

    (async () => {
      const { PushNotifications } = await import("@capacitor/push-notifications");
      const handles = await Promise.all([
        PushNotifications.addListener("registration", (t) => {
          registerNativePushToken(t.value).catch((err) => Sentry.captureException(err, { tags: { feature: "apns" } }));
        }),
        PushNotifications.addListener("registrationError", (e) =>
          Sentry.captureMessage(`APNs registration failed: ${e.error}`, { level: "warning" }),
        ),
        PushNotifications.addListener("pushNotificationActionPerformed", async (action) => {
          const url = action.notification.data?.url;
          if (typeof url !== "string" || !url.startsWith("/")) return;
          // Opening a post from its push reads that notification, so the icon badge drops too.
          await openedFromNotification(url).catch(() => {});
          window.location.href = url;
        }),
        // Every return to the app re-syncs the icon badge with the bell (not only the first load).
        App.addListener("resume", () => {
          refreshAppBadge().catch(() => {});
        }),
      ]);
      cleanup = () => handles.forEach((h) => h.remove());

      let perm = await PushNotifications.checkPermissions();
      if (perm.receive === "prompt" || perm.receive === "prompt-with-rationale") {
        perm = await PushNotifications.requestPermissions();
      }
      if (perm.receive === "granted") {
        await PushNotifications.register();
        refreshAppBadge().catch(() => {});
      }
    })().catch((err) => Sentry.captureException(err, { tags: { feature: "apns" } }));

    return () => cleanup?.();
  }, []);

  return null;
}
