"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect, useRef, useState } from "react";
import {
  getBackfillInfo,
  runBackfill,
  startFreeBackfill,
  type BackfillInfo,
  type BackfillProgress,
  type BackfillRun,
} from "@/lib/brownieBackfill";
import {
  getBackfillProducts,
  isNativePurchasesAvailable,
  purchaseBackfill,
  type BackfillProduct,
} from "@/lib/nativePurchases";
import { useSettings } from "../SettingsProvider";

const LABEL: Record<BackfillRun["kind"], string> = {
  "90d": "the last 90 days",
  "1y": "the last year",
  "2y": "the last 2 years",
  "3y": "the last 3 years",
};

// "Fill in the past": Brownie posts the days you never got to — Pro includes the last 90 days once;
// 1, 2 or 3 years are one-time purchases. The phone does the work, so the app stays open while
// it runs; it saves its place and resumes where it stopped.
export function BrownieBackfill({ familyId, isPaid }: { familyId: number; isPaid: boolean }) {
  const { t } = useSettings();
  const [info, setInfo] = useState<BackfillInfo | null>(null);
  const [products, setProducts] = useState<BackfillProduct[]>([]);
  const [progress, setProgress] = useState<BackfillProgress | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const stop = useRef(false);

  useEffect(() => {
    getBackfillInfo().then(setInfo).catch((err) => Sentry.captureException(err, { tags: { feature: "backfill" } }));
    if (isNativePurchasesAvailable()) getBackfillProducts(familyId).then(setProducts).catch(() => setProducts([]));
    return () => {
      stop.current = true;
    };
  }, [familyId]);

  async function go(run: BackfillRun, latest: BackfillInfo) {
    setBusy(true);
    setMessage(null);
    stop.current = false;
    try {
      const result = await runBackfill(run, latest, setProgress, () => stop.current);
      setMessage(
        result.finished
          ? t("Done! Brownie filled in {n} days.").replace("{n}", String(result.posted))
          : t("Paused. Open this screen again to continue where Brownie stopped."),
      );
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "backfill" } });
      setMessage(t("Something went wrong. Please try again."));
    } finally {
      setBusy(false);
      setProgress(null);
      getBackfillInfo().then(setInfo).catch(() => {});
    }
  }

  async function startFree() {
    const id = await startFreeBackfill();
    const latest = await getBackfillInfo();
    setInfo(latest);
    const run = latest.runs.find((r) => r.id === id);
    if (run) await go(run, latest);
    else setMessage(t("Brownie is part of Roun Pro."));
  }

  async function buy(product: BackfillProduct) {
    setBusy(true);
    setMessage(null);
    try {
      const before = new Set((info?.runs ?? []).map((r) => r.id));
      if ((await purchaseBackfill(familyId, product)) !== "purchased") return;
      setMessage(t("Purchase complete — getting ready…"));
      // The run is created by the store's webhook; give it up to a minute to arrive.
      for (let i = 0; i < 20; i++) {
        const latest = await getBackfillInfo();
        const run = latest.runs.find((r) => !before.has(r.id) && r.kind === product.kind && !r.completed);
        if (run) {
          setInfo(latest);
          setBusy(false);
          return go(run, latest);
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      setMessage(t("Your purchase went through. It will appear here in a moment — check back shortly."));
    } catch (err) {
      Sentry.captureException(err, { tags: { feature: "backfill" } });
      setMessage(t("Something went wrong. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  if (!info) return null;
  const open = info.runs.filter((r) => !r.completed);
  const usedFree = info.runs.some((r) => r.kind === "90d");

  return (
    <div className="flex flex-col gap-2 border-t border-brand-100 pt-3 dark:border-brand-900/50">
      <p className="font-heading text-sm font-semibold text-brand-800 dark:text-brand-200">{t("Fill in the past")}</p>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        {t("Fell behind? Brownie can post the days you missed, one entry per day, from the photos already on your phone. Days you already posted are left alone.")}
      </p>

      {progress ? (
        <div className="flex flex-col gap-1">
          <div className="h-2 overflow-hidden rounded-full bg-brand-100 dark:bg-brand-900/50">
            <div
              className="h-full bg-brand-600 transition-all"
              style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
            />
          </div>
          <p className="text-xs text-zinc-600 dark:text-zinc-300">
            {t("{done} of {total} days · {posted} posted · keep the app open").replace("{done}", String(progress.done)).replace("{total}", String(progress.total)).replace("{posted}", String(progress.posted))}
          </p>
        </div>
      ) : (
        <>
          {open.map((run) => (
            <button
              key={run.id}
              type="button"
              disabled={busy}
              onClick={() => go(run, info)}
              className="rounded-full bg-brand-600 px-4 py-2 font-heading text-sm font-semibold text-white disabled:opacity-60"
            >
              {t(run.cursor ? "Continue filling in {range}" : "Fill in {range}").replace("{range}", t(LABEL[run.kind]))}
            </button>
          ))}
          {isPaid && !usedFree && info.isTrial && (
            <p className="rounded-2xl bg-brand-50 px-3 py-2 text-xs text-brand-700 dark:bg-brand-950/40 dark:text-brand-300">
              {t("Filling in the last 90 days is free with Pro — it unlocks when your free trial ends.")}
            </p>
          )}
          {isPaid && !usedFree && !info.isTrial && (
            <button
              type="button"
              disabled={busy}
              onClick={startFree}
              className="rounded-full border border-brand-300 px-4 py-2 font-heading text-sm font-semibold text-brand-700 disabled:opacity-60 dark:border-brand-700 dark:text-brand-300"
            >
              {t("Fill in the last 90 days — free with Pro")}
            </button>
          )}
          {products.map((p) => (
            <button
              key={p.kind}
              type="button"
              disabled={busy}
              onClick={() => buy(p)}
              className="flex items-center justify-between rounded-full border border-brand-200 px-4 py-2 text-sm text-zinc-700 disabled:opacity-60 dark:border-brand-800 dark:text-zinc-200"
            >
              <span>{t("Fill in {range}").replace("{range}", t(LABEL[p.kind]))}</span>
              <span className="font-semibold">{p.priceLabel}</span>
            </button>
          ))}
          {products.length > 0 && (
            <p className="text-[11px] text-zinc-400">
              {t("One-time purchase, charged to your Apple Account. Each purchase fills in that period once.")}
            </p>
          )}
        </>
      )}
      {message && <p className="text-xs text-brand-700 dark:text-brand-300">{message}</p>}
    </div>
  );
}
