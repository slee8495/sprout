"use client";

import { Capacitor } from "@capacitor/core";
import { useState } from "react";
import { useSettings } from "../SettingsProvider";

type Month = { month: string; count: number; url: string };

// "Download all photos": the family's photos as one ZIP per month, a folder per day inside.
// In the iPhone app the ZIP opens in the system browser (its download manager handles big files);
// on the web it downloads directly.
export function PhotoExportCard() {
  const { t, locale } = useSettings();
  const [months, setMonths] = useState<Month[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [all, setAll] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch("/api/export/photos", { credentials: "include" });
      setMonths(res.ok ? (await res.json()).months : []);
    } finally {
      setLoading(false);
    }
  }

  async function open(url: string) {
    if (Capacitor.isNativePlatform()) {
      const { Browser } = await import("@capacitor/browser");
      await Browser.open({ url });
    } else {
      const a = document.createElement("a");
      a.href = url;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  }

  // Web only: one month after another, a few seconds apart so the browser doesn't block them.
  async function downloadAll() {
    if (!months) return;
    for (const m of [...months].reverse()) {
      setAll(m.month);
      await open(m.url);
      await new Promise((r) => setTimeout(r, 4000));
    }
    setAll(null);
  }

  const label = (month: string) =>
    new Date(`${month}-15T12:00:00Z`).toLocaleDateString(locale, { year: "numeric", month: "long", timeZone: "UTC" });

  return (
    <section className="flex flex-col gap-3 rounded-3xl border border-brand-200/70 bg-white p-4 dark:border-brand-800/50 dark:bg-zinc-900">
      <h2 className="font-heading text-sm font-semibold text-brand-800 dark:text-brand-200">📥 {t("Download all photos")}</h2>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        {t("Every photo in your journal, one ZIP file per month with a folder for each day.")}
      </p>
      {months === null ? (
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="rounded-full border border-brand-300 px-4 py-2 font-heading text-sm font-semibold text-brand-700 disabled:opacity-60 dark:border-brand-700 dark:text-brand-300"
        >
          {loading ? t("Loading…") : t("Show months")}
        </button>
      ) : months.length === 0 ? (
        <p className="text-xs text-zinc-500">{t("No photos yet.")}</p>
      ) : (
        <>
          {!Capacitor.isNativePlatform() && months.length > 1 && (
            <button
              type="button"
              onClick={downloadAll}
              disabled={!!all}
              className="rounded-full bg-brand-600 px-4 py-2 font-heading text-sm font-semibold text-white disabled:opacity-60"
            >
              {all ? t("Downloading {month}…").replace("{month}", label(all)) : t("Download everything")}
            </button>
          )}
          <ul className="flex max-h-72 flex-col divide-y divide-brand-100 overflow-y-auto dark:divide-brand-900/50">
            {months.map((m) => (
              <li key={m.month} className="flex items-center justify-between py-2 text-sm text-zinc-700 dark:text-zinc-200">
                <span>
                  {label(m.month)} <span className="text-xs text-zinc-400">· {t("{n} photos").replace("{n}", String(m.count))}</span>
                </span>
                <button type="button" onClick={() => open(m.url)} className="text-sm font-semibold text-brand-700 dark:text-brand-300">
                  {t("Download")}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
