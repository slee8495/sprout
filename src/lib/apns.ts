import { createPrivateKey, sign } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";

// Native iPhone push through Apple's APNs HTTP/2 API, for the Roun app (the web-push path in
// push.ts can't reach the app's web view). Device tokens are stored in push_subscriptions with
// endpoint `apns:<hex token>` so no schema change was needed.
//
// Credentials: an Apple key with "Apple Push Notifications service" enabled. APNS_KEY_ID /
// APNS_KEY when set, else the Sign in with Apple key (AUTH_APPLE_KEY_ID / AUTH_APPLE_KEY) once
// APNs is enabled on it in the developer portal. Team: APNS_TEAM_ID or AUTH_APPLE_TEAM_ID.
const BUNDLE_ID = process.env.APNS_BUNDLE_ID ?? "dev.slstudio.sprout";
const HOST = process.env.APNS_SANDBOX === "1" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com";

export const APNS_PREFIX = "apns:";

function credentials() {
  const keyId = process.env.APNS_KEY_ID ?? process.env.AUTH_APPLE_KEY_ID;
  const key = process.env.APNS_KEY ?? process.env.AUTH_APPLE_KEY;
  const teamId = process.env.APNS_TEAM_ID ?? process.env.AUTH_APPLE_TEAM_ID;
  return keyId && key && teamId ? { keyId, key: key.replace(/\\n/g, "\n"), teamId } : null;
}

export function apnsConfigured() {
  return credentials() !== null;
}

// Apple wants the provider token refreshed at most every 20-60 minutes; cache for 40.
let cached: { token: string; at: number } | null = null;
function providerToken(): string {
  const creds = credentials();
  if (!creds) throw new Error("APNs credentials missing");
  if (cached && Date.now() - cached.at < 40 * 60_000) return cached.token;
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "ES256", kid: creds.keyId })}.${b64({ iss: creds.teamId, iat: Math.floor(Date.now() / 1000) })}`;
  const signature = sign("sha256", Buffer.from(unsigned), { key: createPrivateKey(creds.key), dsaEncoding: "ieee-p1363" });
  cached = { token: `${unsigned}.${signature.toString("base64url")}`, at: Date.now() };
  return cached.token;
}

export type ApnsResult = { ok: true } | { ok: false; status: number; reason?: string; gone: boolean };

function sendOne(session: ClientHttp2Session, deviceToken: string, body: string): Promise<ApnsResult> {
  return new Promise((resolve) => {
    const req = session.request({
      ":method": "POST",
      ":path": `/3/device/${deviceToken}`,
      authorization: `bearer ${providerToken()}`,
      "apns-topic": BUNDLE_ID,
      "apns-push-type": "alert",
      "apns-priority": "10",
      "content-type": "application/json",
    });
    let status = 0;
    let data = "";
    req.on("response", (headers) => {
      status = Number(headers[":status"]);
    });
    req.setEncoding("utf8");
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      if (status === 200) return resolve({ ok: true });
      let reason: string | undefined;
      try {
        reason = JSON.parse(data).reason;
      } catch {}
      // 410 = the app was removed; BadDeviceToken = a token from the other APNs environment or junk.
      resolve({ ok: false, status, reason, gone: status === 410 || reason === "BadDeviceToken" || reason === "Unregistered" });
    });
    req.on("error", (err) => resolve({ ok: false, status: 0, reason: err.message, gone: false }));
    req.end(body);
  });
}

export async function sendApns(
  deviceTokens: string[],
  payload: { title: string; body: string; url?: string },
  badges?: Map<string, number>,
): Promise<Map<string, ApnsResult>> {
  const results = new Map<string, ApnsResult>();
  if (!deviceTokens.length || !apnsConfigured()) return results;
  const session = connect(HOST);
  try {
    await Promise.all(
      deviceTokens.map(async (t) => {
        const badge = badges?.get(t);
        const body = JSON.stringify({
          aps: {
            alert: { title: payload.title, body: payload.body },
            sound: "default",
            ...(badge !== undefined ? { badge } : {}),
          },
          url: payload.url,
        });
        results.set(t, await sendOne(session, t, body));
      }),
    );
  } finally {
    session.close();
  }
  return results;
}

// Badge-only update (no alert, no sound): keeps the app-icon number in step with the bell after
// notifications are read. Apple accepts it as an alert-type push carrying only `badge`.
export async function sendApnsBadge(deviceTokens: string[], badge: number): Promise<Map<string, ApnsResult>> {
  const results = new Map<string, ApnsResult>();
  if (!deviceTokens.length || !apnsConfigured()) return results;
  const session = connect(HOST);
  try {
    const body = JSON.stringify({ aps: { badge } });
    await Promise.all(deviceTokens.map(async (t) => results.set(t, await sendOne(session, t, body))));
  } finally {
    session.close();
  }
  return results;
}
