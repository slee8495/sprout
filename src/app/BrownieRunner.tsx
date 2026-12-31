"use client";

import * as Sentry from "@sentry/nextjs";
import { App } from "@capacitor/app";
import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import { useEffect, useState } from "react";
import { isBrownieSupported, runBrownie, type BrownieRun } from "@/lib/brownie";
import { useSettings } from "./SettingsProvider";

// Runs Brownie whenever the app opens or comes back to the foreground and shows a short note when
// it posted something. Tapping the nightly reminder ("Tap to share today's photos") shares today
// even if there are only one or two photos, and always says what happened — before, a quiet day
// (< 3 photos) made the tap open Roun with nothing new and no word why.
export function BrownieRunner() {
  const { t } = useSettings();
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!isBrownieSupported()) return;
    let cancelled = false;

    const show = (text: string) => {
      if (cancelled) return;
      setNote(text);
      setTimeout(() => setNote(null), 6000);
    };
    const posted = (result: BrownieRun) => {
      if (result.status !== "posted") return false;
      const photos = result.days.reduce((sum, d) => sum + d.photos, 0);
      show(t("Brownie shared {n} photos with your family. Add your words!").replace("{n}", String(photos)));
      return true;
    };

    const run = () =>
      runBrownie()
        .then(posted)
        .catch((err) => Sentry.captureException(err, { tags: { feature: "brownie" } }));

    // Reminder tapped: let the regular run (started by open/resume) finish, then share today.
    const fromReminder = async () => {
      try {
        await runBrownie().then(posted);
        const result = await runBrownie({ force: true });
        if (result.status === "posted") posted(result);
        else if (result.status === "pro_required") show(t("Brownie is part of Roun Pro."));
        else if (result.status === "error") show(result.message);
        else if (result.today === "done") show(t("Today's photos are already in Roun."));
        else if (!result.today) show(t("No new photos from today yet."));
        else show(t("Something went wrong. Please try again."));
      } catch (err) {
        Sentry.captureException(err, { tags: { feature: "brownie" } });
        show(t("Something went wrong. Please try again."));
      }
    };

    run();
    const subs: Promise<PluginListenerHandle>[] = [App.addListener("resume", run)];
    if (Capacitor.isPluginAvailable("LocalNotifications")) {
      subs.push(
        import("@capacitor/local-notifications").then(({ LocalNotifications }) =>
          LocalNotifications.addListener("localNotificationActionPerformed", (action) => {
            if (action.notification.id === 2121) fromReminder();
          }),
        ),
      );
    }
    return () => {
      cancelled = true;
      subs.forEach((sub) => sub.then((s) => s.remove()).catch(() => {}));
    };
  }, [t]);

  if (!note) return null;
  return (
    <div
      role="status"
      className="fixed inset-x-4 top-[calc(env(safe-area-inset-top)+12px)] z-50 mx-auto max-w-md rounded-2xl border border-brand-200 bg-white px-4 py-3 text-sm text-brand-800 shadow-lg dark:border-brand-800 dark:bg-zinc-900 dark:text-brand-200"
    >
      🐶 {note}
    </div>
  );
}
