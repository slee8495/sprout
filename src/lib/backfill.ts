import { sql } from "drizzle-orm";
import { db } from "@/db";

// Brownie backfill: post the past — Pro includes one 90-day run; 1, 2 and 3 years are one-time
// App Store purchases (consumables). Shared by the webhook, /api/brownie/backfill and /api/brownie.
export const BACKFILL_DAYS = { "90d": 90, "1y": 365, "2y": 730, "3y": 1095 } as const;
export type BackfillKind = keyof typeof BACKFILL_DAYS;

export const BACKFILL_PRODUCTS: Record<Exclude<BackfillKind, "90d">, string> = {
  "1y": "dev.slstudio.sprout.backfill.1y",
  "2y": "dev.slstudio.sprout.backfill.2y",
  "3y": "dev.slstudio.sprout.backfill.3y",
};

export function kindForProduct(productId: string | undefined): BackfillKind | null {
  const hit = Object.entries(BACKFILL_PRODUCTS).find(([, id]) => id === productId);
  return hit ? (hit[0] as BackfillKind) : null;
}

export function isBackfillKind(k: string): k is BackfillKind {
  return k in BACKFILL_DAYS;
}

// The oldest day a run of this kind may post, counted back from `today` (YYYY-MM-DD).
export function backfillStart(kind: BackfillKind, today: string): string {
  return new Date(Date.parse(today) - BACKFILL_DAYS[kind] * 86_400_000).toISOString().slice(0, 10);
}

// The table is created on first use instead of through a migration (prod migrations need a manual
// drizzle-kit step); the definition matches brownieBackfills in src/db/schema.ts.
let ensured: Promise<unknown> | null = null;
export function ensureBackfillTable() {
  ensured ??= db
    .execute(
      sql`CREATE TABLE IF NOT EXISTS brownie_backfills (
        id serial PRIMARY KEY,
        family_id integer NOT NULL REFERENCES families(id),
        kind varchar(8) NOT NULL,
        transaction_id text UNIQUE,
        cursor date,
        completed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT now()
      )`,
    )
    .catch((err) => {
      ensured = null;
      throw err;
    });
  return ensured;
}
