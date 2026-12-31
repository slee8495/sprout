"use client";

import { Capacitor } from "@capacitor/core";
import { Preferences } from "@capacitor/preferences";
import { Media } from "@capacitor-community/media";

// Brownie — Roun Pro's daily auto-post, run on the phone itself (iOS: the Media plugin's
// getMedias is iOS-only). Once a day after the chosen hour it picks up to 12 of the day's photos,
// shrinks them and sends them to /api/brownie, which keeps 3-5, adds hashtags, posts and tells
// the family. Days are re-checked for LOOKBACK_DAYS so photos that reach the phone late (iCloud,
// AirDrop) still post on the day they were taken. Settings live on the device (Preferences).

const KEY = { enabled: "brownie.enabled", notify: "brownie.notify", hour: "brownie.hour", since: "brownie.since", done: "brownie.done", seen: "brownie.seen" };
export const DEFAULT_HOUR = 21;
const LOOKBACK_DAYS = 3;
const MIN_PHOTOS = 3;
const MAX_CANDIDATES = 12;
const BURST_MS = 20_000;
const UPLOAD_SIDE = 1280;

export type BrownieSettings = { enabled: boolean; notify: boolean; hour: number };
export type BrownieDayResult = { date: string; photos: number; hashtags: string[]; entryId: number };
export type BrownieRun =
  | { status: "posted"; days: BrownieDayResult[] }
  // today: "done" = today's entry already exists; a number = how many of today's photos the phone has.
  // window = a forced run looked at the whole lookback window (not just today) and found nothing new.
  | { status: "nothing"; today?: "done" | number; window?: boolean }
  | { status: "pro_required" }
  // The phone won't let Roun read the photo library (denied, or "Limited Access").
  | { status: "no_access" }
  // There were photos to post but none could be opened (e.g. still downloading from iCloud).
  | { status: "unreadable" }
  | { status: "error"; message: string };

export function isBrownieSupported(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "ios";
}

async function get(key: string) {
  return (await Preferences.get({ key })).value;
}

export async function getBrownieSettings(): Promise<BrownieSettings> {
  const [enabled, notify, hour] = await Promise.all([get(KEY.enabled), get(KEY.notify), get(KEY.hour)]);
  return { enabled: enabled === "1", notify: notify !== "0", hour: hour ? Number(hour) : DEFAULT_HOUR };
}

export async function saveBrownieSettings(next: BrownieSettings) {
  const was = await getBrownieSettings();
  await Promise.all([
    Preferences.set({ key: KEY.enabled, value: next.enabled ? "1" : "0" }),
    Preferences.set({ key: KEY.notify, value: next.notify ? "1" : "0" }),
    Preferences.set({ key: KEY.hour, value: String(next.hour) }),
  ]);
  // Turning it on starts from today, not from three days of old photos.
  if (next.enabled && !was.enabled) await Preferences.set({ key: KEY.since, value: localDate(new Date()) });
  await scheduleReminder(next);
}

export function localDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function getDone(): Promise<Record<string, number | "none">> {
  try {
    return JSON.parse((await get(KEY.done)) ?? "{}");
  } catch {
    return {};
  }
}

async function markDone(date: string, value: number | "none") {
  const done = await getDone();
  done[date] = value;
  // Keep the map small: only the last couple of weeks matter.
  const cutoff = localDate(new Date(Date.now() - 14 * 86_400_000));
  for (const d of Object.keys(done)) if (d < cutoff) delete done[d];
  await Preferences.set({ key: KEY.done, value: JSON.stringify(done) });
}

// Photo ids each posted day already had when it was posted (or last checked): anything new later
// is a late arrival worth a look. Kept for the last two weeks only.
async function getSeen(): Promise<Record<string, string[]>> {
  try {
    return JSON.parse((await get(KEY.seen)) ?? "{}");
  } catch {
    return {};
  }
}

async function setSeen(day: string, ids: string[]) {
  const seen = await getSeen();
  seen[day] = ids;
  const cutoff = localDate(new Date(Date.now() - 14 * 86_400_000));
  for (const d of Object.keys(seen)) if (d < cutoff) delete seen[d];
  await Preferences.set({ key: KEY.seen, value: JSON.stringify(seen) });
}

export type Asset = { identifier: string; time: number; index: number };

// One cheap listing (tiny thumbnails) of recent photos, grouped by the local day they were taken.
async function recentPhotosByDay(): Promise<Map<string, Asset[]>> {
  const { medias } = await Media.getMedias({
    quantity: 500,
    types: "photos",
    thumbnailWidth: 8,
    thumbnailHeight: 8,
    thumbnailQuality: 10,
    sort: [{ key: "creationDate", ascending: false }],
  });
  const byDay = new Map<string, Asset[]>();
  for (const [index, m] of medias.entries()) {
    // Screenshots and screen-shaped saves are taller than any camera photo (camera tops out at 16:9).
    const tall = Math.max(m.fullWidth, m.fullHeight) / Math.max(1, Math.min(m.fullWidth, m.fullHeight));
    if (tall > 2) continue;
    const time = Date.parse(m.creationDate);
    if (!Number.isFinite(time)) continue;
    const day = localDate(new Date(time));
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)!.push({ identifier: m.identifier, time, index });
  }
  return byDay;
}

// Bursts collapse to one shot; then up to 12 spread evenly over the day for the server to judge.
export function candidates(assets: Asset[]): Asset[] {
  const sorted = [...assets].sort((a, b) => a.time - b.time);
  const scenes: Asset[][] = [];
  for (const a of sorted) {
    const last = scenes.at(-1);
    if (last && a.time - last.at(-1)!.time <= BURST_MS) last.push(a);
    else scenes.push([a]);
  }
  const picks = scenes.map((s) => s[Math.floor(s.length / 2)]);
  if (picks.length <= MAX_CANDIDATES) return picks;
  const step = picks.length / MAX_CANDIDATES;
  return Array.from({ length: MAX_CANDIDATES }, (_, i) => picks[Math.floor(i * step)]);
}

export async function shrink(identifier: string): Promise<Blob | null> {
  try {
    const { path } = await Media.getMediaByIdentifier({ identifier });
    const img = new Image();
    img.src = Capacitor.convertFileSrc(path);
    await img.decode();
    const scale = Math.min(1, UPLOAD_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", 0.78));
  } catch {
    return null;
  }
}

// Fallback when the full-size file can't be read from the web view (the app loads the live site,
// so a local file URL may be off-limits): ask the plugin for large thumbnails instead. It returns
// the newest N photos, so N reaches back to the oldest candidate.
export async function largeThumbs(assets: Asset[]): Promise<Blob[]> {
  const quantity = Math.max(...assets.map((a) => a.index)) + 1;
  const { medias } = await Media.getMedias({
    quantity,
    types: "photos",
    thumbnailWidth: UPLOAD_SIDE,
    thumbnailHeight: UPLOAD_SIDE,
    thumbnailQuality: 78,
    sort: [{ key: "creationDate", ascending: false }],
  });
  const wanted = new Set(assets.map((a) => a.identifier));
  const blobs: Blob[] = [];
  for (const m of medias) {
    if (!wanted.has(m.identifier) || !m.data) continue;
    const bin = atob(m.data.replace(/^data:[^,]*,/, ""));
    blobs.push(new Blob([Uint8Array.from(bin, (c) => c.charCodeAt(0))], { type: "image/jpeg" }));
  }
  return blobs;
}

let running: Promise<BrownieRun> | null = null;
let runningForced = false;

// `force` = the "Post today now" button (or the reminder tap): today runs even before the hour, and
// every day still waiting in the window posts even with only one or two photos — before, a thin
// yesterday kept waiting for iCloud and the button only ever looked at today.
// A forced call never just joins a regular run already in flight (the one the app starts on open):
// it waits for it, then runs forced. Joining it made a tap right after opening the app report the
// regular run's "nothing" and post nothing.
export function runBrownie(opts: { force?: boolean } = {}): Promise<BrownieRun> {
  const force = !!opts.force;
  if (running && (runningForced || !force)) return running;
  const before = running ?? Promise.resolve(null);
  const run: Promise<BrownieRun> = before.catch(() => null).then(() => doRun({ force }));
  running = run;
  runningForced = force;
  run
    .finally(() => {
      if (running === run) {
        running = null;
        runningForced = false;
      }
    })
    .catch(() => {});
  return run;
}

async function doRun({ force = false }: { force?: boolean }): Promise<BrownieRun> {
  if (!isBrownieSupported()) return { status: "nothing" };
  const settings = await getBrownieSettings();
  if (!settings.enabled && !force) return { status: "nothing" };

  const now = new Date();
  const today = localDate(now);
  // `since` keeps a fresh switch-on from posting old photos; a tap on "post now" asks for the window.
  const since = force ? "" : ((await get(KEY.since)) ?? today);
  const done = await getDone();
  const days: string[] = [];
  const lateDays: string[] = []; // already posted, still inside the window: check for late photos
  for (let back = LOOKBACK_DAYS; back >= 0; back--) {
    const day = localDate(new Date(now.getTime() - back * 86_400_000));
    if (day < since) continue;
    if (typeof done[day] === "number") {
      lateDays.push(day);
      continue;
    }
    if (done[day] !== undefined) continue;
    if (day === today && !force && now.getHours() < settings.hour) continue;
    days.push(day);
  }
  if (!days.length && !lateDays.length) return { status: "nothing", today: typeof done[today] === "number" ? "done" : undefined, window: force };

  let byDay: Map<string, Asset[]>;
  try {
    byDay = await recentPhotosByDay();
  } catch (err) {
    if (/not allowed/i.test(String((err as Error)?.message ?? err))) return { status: "no_access" };
    throw err;
  }
  const posted: BrownieDayResult[] = [];
  let unreadable = 0;
  for (const day of days) {
    const assets = byDay.get(day) ?? [];
    const lastChance = day <= localDate(new Date(now.getTime() - LOOKBACK_DAYS * 86_400_000));
    if (!assets.length) {
      if (lastChance) await markDone(day, "none");
      continue;
    }
    // A thin day may still be syncing in from iCloud: wait, unless it's the last look or a manual run.
    if (assets.length < MIN_PHOTOS && !lastChance && !force) continue;

    const picks = candidates(assets);
    let blobs = (await Promise.all(picks.map((a) => shrink(a.identifier)))).filter((b): b is Blob => !!b);
    if (!blobs.length) blobs = await largeThumbs(picks).catch(() => []);
    if (!blobs.length) {
      unreadable++;
      continue;
    }

    const form = new FormData();
    form.set("entryDate", day);
    if (!settings.notify) form.set("notify", "0");
    blobs.forEach((b, i) => form.append("photos", b, `brownie-${day}-${i + 1}.jpg`));
    const res = await fetch("/api/brownie", { method: "POST", body: form, credentials: "include" });
    if (res.status === 402) return { status: "pro_required" };
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return posted.length ? { status: "posted", days: posted } : { status: "error", message: body.error ?? `HTTP ${res.status}` };
    }
    const data = await res.json();
    await markDone(day, data.entryId);
    await setSeen(day, assets.map((a) => a.identifier));
    posted.push({ date: day, photos: data.photos, hashtags: data.hashtags ?? [], entryId: data.entryId });
  }

  // Late photos (taken after the evening run, or synced late) for days already posted: the server
  // adds 0-2 that show a different moment to that day's entry, quietly.
  const seen = await getSeen();
  for (const day of lateDays) {
    const entryId = done[day] as number;
    const assets = byDay.get(day) ?? [];
    const before = seen[day];
    if (!before) {
      await setSeen(day, assets.map((a) => a.identifier)); // posted before this feature: start from now
      continue;
    }
    const known = new Set(before);
    const fresh = assets.filter((a) => !known.has(a.identifier));
    if (!fresh.length) continue;
    const picks = candidates(fresh).slice(0, 6);
    let blobs = (await Promise.all(picks.map((a) => shrink(a.identifier)))).filter((b): b is Blob => !!b);
    if (!blobs.length) blobs = await largeThumbs(picks);
    if (!blobs.length) continue;
    const form = new FormData();
    form.set("entryDate", day);
    form.set("appendTo", String(entryId));
    blobs.forEach((b, i) => form.append("photos", b, `brownie-late-${day}-${i + 1}.jpg`));
    const res = await fetch("/api/brownie", { method: "POST", body: form, credentials: "include" }).catch(() => null);
    // Only remember them once the server has judged them; otherwise look again next time.
    if (res?.ok) await setSeen(day, [...before, ...fresh.map((a) => a.identifier)]);
  }

  if (posted.length) return { status: "posted", days: posted };
  if (unreadable) return { status: "unreadable" };
  return { status: "nothing", today: typeof done[today] === "number" ? "done" : (byDay.get(today) ?? []).length, window: force };
}

// The nightly nudge at the chosen hour. Needs the LocalNotifications plugin, which only ships in
// app builds that include it — older builds simply run Brownie the next time the app opens.
async function scheduleReminder(settings: BrownieSettings) {
  if (!Capacitor.isPluginAvailable("LocalNotifications")) return;
  const { LocalNotifications } = await import("@capacitor/local-notifications");
  await LocalNotifications.cancel({ notifications: [{ id: 2121 }] }).catch(() => {});
  if (!settings.enabled) return;
  const perm = await LocalNotifications.requestPermissions();
  if (perm.display !== "granted") return;
  await LocalNotifications.schedule({
    notifications: [
      {
        id: 2121,
        title: "Brownie",
        body: "Tap to share today's photos with your family 📷",
        schedule: { on: { hour: settings.hour, minute: 0 }, allowWhileIdle: true },
        extra: { url: "/?brownie=1" },
      },
    ],
  });
}

// What to tell the parent after a run they asked for (button or reminder tap) — every outcome gets
// a line, so a tap never ends in silence.
export function brownieRunMessage(result: BrownieRun, t: (s: string) => string): string {
  switch (result.status) {
    case "posted": {
      const photos = result.days.reduce((sum, d) => sum + d.photos, 0);
      return t("Brownie shared {n} photos with your family. Add your words!").replace("{n}", String(photos));
    }
    case "pro_required":
      return t("Brownie is part of Roun Pro.");
    case "no_access":
      return t("Roun can't see your photos. In iPhone Settings › Roun › Photos, choose Full Access.");
    case "unreadable":
      return t("Brownie couldn't open your photos yet — they may still be downloading from iCloud. Try again in a minute.");
    case "error":
      return result.message;
    case "nothing":
      if (result.today === "done") return t("Today's photos are already in Roun.");
      return result.window ? t("No new photos from the last 3 days to share.") : t("No new photos from today yet.");
  }
}
