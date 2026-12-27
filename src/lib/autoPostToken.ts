import { createHmac, timingSafeEqual } from "node:crypto";

// Bearer token for the Mac-side daily auto-post loop (automation/auto_post). Derived from
// AUTH_SECRET instead of stored, so it needs no table or migration: `rap_<userId>_<hmac>`.
// Bump VERSION to invalidate every token at once if one ever leaks.
const VERSION = "v1";

function sign(userId: number): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return createHmac("sha256", secret).update(`roun-auto-post:${VERSION}:${userId}`).digest("base64url").slice(0, 32);
}

export function autoPostToken(userId: number): string {
  return `rap_${userId}_${sign(userId)}`;
}

// Returns the user id the token was issued for, or null if it doesn't verify.
export function verifyAutoPostToken(header: string | null): number | null {
  const token = header?.replace(/^Bearer\s+/i, "").trim();
  const match = token?.match(/^rap_(\d+)_([A-Za-z0-9_-]{32})$/);
  if (!match) return null;
  const userId = Number(match[1]);
  const expected = Buffer.from(sign(userId));
  const given = Buffer.from(match[2]);
  return expected.length === given.length && timingSafeEqual(expected, given) ? userId : null;
}
