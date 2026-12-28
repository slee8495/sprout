"use client";

import * as Sentry from "@sentry/nextjs";
import { App } from "@capacitor/app";
import { useEffect, useState } from "react";
import { isBrownieSupported, runBrownie, type BrownieRun } from "@/lib/brownie";
import { useSettings } from "./SettingsProvider";

// Runs Brownie whenever the app opens or comes back to the foreground (including from its 9pm
// reminder) and shows a short note when it posted something. Renders nothing otherwise.
export function BrownieRunner() {
  const { t } = useSettings();
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    if (!isBrownieSupported()) return;
    let cancelled = false;

    const run = () =>
      runBrownie()
        .then((result: BrownieRun) => {
          if (cancelled || result.status !== "posted") return;
          const photos = result.days.reduce((sum, d) => sum + d.photos, 0);
          setNote(t("Brownie shared {n} photos with your family. Add your words!").replace("{n}", String(photos)));
          setTimeout(() => setNote(null), 6000);
        })
        .catch((err) => Sentry.captureException(err, { tags: { feature: "brownie" } }));

    run();
    const sub = App.addListener("resume", run);
    return () => {
      cancelled = true;
      sub.then((s) => s.remove());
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
