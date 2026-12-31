"use client";

import { Media } from "@capacitor-community/media";
import { candidates, fitUploadBudget, largeThumbs, localDate, shrink, type Asset } from "./brownie";

// Brownie backfill — "fill in the past". Pro's free 90 days, or a purchased 1/2/3 years. The phone
// walks the range oldest day first, skips days that already have a post (or come before the first
// child's birthday), sends each day's candidates to /api/brownie with backfill=<run id>, and saves
// its place on the server after every day so a run picks up where it stopped.

export type BackfillRun = {
  id: number;
  kind: "90d" | "1y" | "2y" | "3y";
  start: string | null;
  cursor: string | null;
  completed: boolean;
};
export type BackfillInfo = {
  today: string;
  isPaid: boolean;
  isTrial: boolean;
  earliestBirth: string | null;
  entryDates: string[];
  runs: BackfillRun[];
};
export type BackfillProgress = { done: number; total: number; posted: number; day: string };

export const RUN_DAYS = { "90d": 90, "1y": 365, "2y": 730, "3y": 1095 } as const;

export async function getBackfillInfo(): Promise<BackfillInfo> {
  const res = await fetch("/api/brownie/backfill", { credentials: "include" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function post(body: object) {
  return fetch("/api/brownie/backfill", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function startFreeBackfill(): Promise<number | null> {
  const res = await post({ action: "start-free" });
  if (!res.ok) return null;
  return (await res.json()).id ?? null;
}

const addDays = (day: string, n: number) => new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);

// Photos back to `start`, grouped by day. The plugin only lists "the newest N", so N grows until
// the oldest one listed reaches `start` (or the library runs out).
async function photosByDaySince(start: string): Promise<Map<string, Asset[]>> {
  for (let quantity = 3000; ; quantity *= 3) {
    const { medias } = await Media.getMedias({
      quantity,
      types: "photos",
      thumbnailWidth: 8,
      thumbnailHeight: 8,
      thumbnailQuality: 10,
      sort: [{ key: "creationDate", ascending: false }],
    });
    const oldest = medias.at(-1)?.creationDate;
    const reached = !oldest || localDate(new Date(oldest)) <= start;
    if (medias.length < quantity || reached || quantity >= 60000) {
      const byDay = new Map<string, Asset[]>();
      for (const [index, m] of medias.entries()) {
        const tall = Math.max(m.fullWidth, m.fullHeight) / Math.max(1, Math.min(m.fullWidth, m.fullHeight));
        if (tall > 2) continue;
        const time = Date.parse(m.creationDate);
        if (!Number.isFinite(time)) continue;
        const day = localDate(new Date(time));
        if (day < start) continue;
        if (!byDay.has(day)) byDay.set(day, []);
        byDay.get(day)!.push({ identifier: m.identifier, time, index });
      }
      return byDay;
    }
  }
}

export async function runBackfill(
  run: BackfillRun,
  info: BackfillInfo,
  onProgress: (p: BackfillProgress) => void,
  shouldStop: () => boolean,
): Promise<{ posted: number; finished: boolean }> {
  if (!run.start) return { posted: 0, finished: false };
  const end = addDays(run.start, RUN_DAYS[run.kind] - 1);
  let from = run.cursor ? addDays(run.cursor, 1) : run.start;
  if (info.earliestBirth && info.earliestBirth > from) from = info.earliestBirth;
  const days: string[] = [];
  for (let d = from; d <= end; d = addDays(d, 1)) days.push(d);
  const alreadyPosted = new Set(info.entryDates);

  onProgress({ done: 0, total: days.length, posted: 0, day: from });
  const byDay = days.length ? await photosByDaySince(from) : new Map<string, Asset[]>();
  let posted = 0;
  for (const [i, day] of days.entries()) {
    if (shouldStop()) return { posted, finished: false };
    onProgress({ done: i, total: days.length, posted, day });
    const assets = byDay.get(day) ?? [];
    if (assets.length && !alreadyPosted.has(day)) {
      const picks = candidates(assets);
      let blobs = (await Promise.all(picks.map((a) => shrink(a.identifier)))).filter((b): b is Blob => !!b);
      if (!blobs.length) blobs = await largeThumbs(picks);
      blobs = fitUploadBudget(blobs);
      if (blobs.length) {
        const form = new FormData();
        form.set("entryDate", day);
        form.set("backfill", String(run.id));
        blobs.forEach((b, k) => form.append("photos", b, `backfill-${day}-${k + 1}.jpg`));
        const res = await fetch("/api/brownie", { method: "POST", body: form, credentials: "include" });
        if (res.ok) {
          if ((await res.json()).entryId) posted++;
        } else if (res.status === 402 || res.status === 404) {
          return { posted, finished: false };
        }
        // Any other failure: move on — one bad day shouldn't stop a year.
      }
    }
    await post({ action: "progress", id: run.id, cursor: day }).catch(() => {});
  }
  await post({ action: "complete", id: run.id }).catch(() => {});
  onProgress({ done: days.length, total: days.length, posted, day: end });
  return { posted, finished: true };
}
