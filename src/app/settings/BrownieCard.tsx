"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect, useState, useSyncExternalStore } from "react";
import {
  DEFAULT_HOUR,
  getBrownieSettings,
  isBrownieSupported,
  runBrownie,
  saveBrownieSettings,
  type BrownieSettings,
} from "@/lib/brownie";
import { useSettings } from "../SettingsProvider";
import { BrownieBackfill } from "./BrownieBackfill";

const HOURS = [18, 19, 20, 21, 22, 23];

function subscribeToNothing() {
  return () => {};
}

// Brownie (Roun Pro): every night it picks 3-5 of the day's photos, posts them with hashtags and
// lets the family know — the parent only adds the words. Settings live on this phone.
export function BrownieCard({ isPaid, familyId }: { isPaid: boolean; familyId: number }) {
  const { t } = useSettings();
  const supported = useSyncExternalStore(subscribeToNothing, isBrownieSupported, () => false);
  const [settings, setSettings] = useState<BrownieSettings>({ enabled: false, notify: true, hour: DEFAULT_HOUR });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (supported) getBrownieSettings().then(setSettings);
  }, [supported]);

  async function update(next: BrownieSettings) {
    setSettings(next);
    try {
      await saveBrownieSettings(next);
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "brownie" } });
    }
  }

  async function postNow() {
    setBusy(true);
    setMessage(null);
    try {
      const result = await runBrownie({ force: true });
      if (result.status === "posted") {
        const photos = result.days.reduce((sum, d) => sum + d.photos, 0);
        setMessage(t("Brownie shared {n} photos with your family. Add your words!").replace("{n}", String(photos)));
      } else if (result.status === "pro_required") {
        setMessage(t("Brownie is part of Roun Pro."));
      } else if (result.status === "error") {
        setMessage(result.message);
      } else {
        setMessage(t("No new photos from today yet."));
      }
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "brownie" } });
      setMessage(t("Something went wrong. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="flex flex-col gap-3 rounded-3xl border border-brand-200/70 bg-white p-4 dark:border-brand-800/50 dark:bg-zinc-900">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-heading text-sm font-semibold text-brand-800 dark:text-brand-200">🐶 Brownie</h2>
        <span className="rounded-full bg-brand-100 px-2 py-0.5 text-[11px] font-semibold text-brand-700 dark:bg-brand-900/50 dark:text-brand-300">
          Pro
        </span>
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        {t("Every night Brownie picks 3-5 of the day's photos, posts them with hashtags and lets your family know. You just add the words.")}
      </p>

      {!supported ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">{t("Available in the Roun iPhone app.")}</p>
      ) : !isPaid ? (
        <p className="text-xs font-medium text-brand-700 dark:text-brand-300">
          {t("Brownie is part of Roun Pro. Start your 7-day free trial in Settings.")}
        </p>
      ) : (
        <>
          <label className="flex items-center justify-between text-sm text-zinc-700 dark:text-zinc-200">
            {t("Post my photos every day")}
            <input
              type="checkbox"
              className="size-5 accent-brand-600"
              checked={settings.enabled}
              onChange={(e) => update({ ...settings, enabled: e.target.checked })}
            />
          </label>
          <label className="flex items-center justify-between text-sm text-zinc-700 dark:text-zinc-200">
            {t("Time")}
            <select
              className="rounded-lg border border-brand-200 bg-transparent px-2 py-1 text-sm dark:border-brand-800"
              value={settings.hour}
              onChange={(e) => update({ ...settings, hour: Number(e.target.value) })}
            >
              {HOURS.map((h) => (
                <option key={h} value={h}>
                  {`${h > 12 ? h - 12 : h}:00 PM`}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center justify-between text-sm text-zinc-700 dark:text-zinc-200">
            {t("Notify my family")}
            <input
              type="checkbox"
              className="size-5 accent-brand-600"
              checked={settings.notify}
              onChange={(e) => update({ ...settings, notify: e.target.checked })}
            />
          </label>
          <button
            type="button"
            onClick={postNow}
            disabled={busy}
            className="rounded-full bg-brand-600 px-4 py-2 font-heading text-sm font-semibold text-white transition-transform hover:scale-105 active:scale-95 disabled:opacity-60"
          >
            {busy ? t("Brownie is picking photos…") : t("Post today's photos now")}
          </button>
        </>
      )}
      {message && <p className="text-xs text-brand-700 dark:text-brand-300">{message}</p>}
      {supported && <BrownieBackfill familyId={familyId} isPaid={isPaid} />}
    </section>
  );
}
